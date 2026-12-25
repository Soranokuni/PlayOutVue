// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { invoke } from '@tauri-apps/api/core';
import SettingsModal from '../SettingsModal.vue';
import { useSettingsStore } from '../../stores/settings';
import { appProfile, loadAppProfile, type AppProfile } from '../../services/appProfile';
import { clearToasts, toasts } from '../../lib/toasts';

vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

/** What Rust holds, and whether it can write it. */
let onDisk: AppProfile;
let diskFails = false;

const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
const button = (text: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
const profileCards = () => [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')];

async function open(section: 'performance' | 'graphics') {
  const wrapper = mount(SettingsModal, { props: { isOpen: true, initialSection: section }, attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(async () => {
  setActivePinia(createPinia());
  clearToasts();
  diskFails = false;
  onDisk = {
    profile: 'normal', chosen: true, suggested: 'light', problem: null,
    modules: { studio: true, mcp: false, scenes3d: false, program_preview: false },
  };
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args: any) => {
    if (command === 'get_app_profile') return structuredClone(onDisk);
    if (command === 'set_app_profile') {
      if (diskFails) throw 'disk full';
      onDisk = { ...onDisk, ...JSON.parse(JSON.stringify(args)) };
      return structuredClone(onDisk);
    }
    return null;
  });
  await loadAppProfile();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Settings, Performance', () => {
  it('shows what the settings file says now, when it was locked at the start', async () => {
    onDisk = { ...onDisk, profile: 'light', modules: { ...onDisk.modules, studio: false } };
    const wrapper = await open('performance');
    expect(profileCards().map((c) => c.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    expect(button('Save')!.disabled).toBe(true);
    wrapper.unmount();
  });

  it('shows the three profiles, the one in use, and the one that suits this PC', async () => {
    const wrapper = await open('performance');
    const cards = profileCards();
    expect(cards.map((c) => c.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(cards.map((c) => c.textContent!.includes('Suits this PC'))).toEqual([true, false, false]);
    expect(button('Save')!.disabled).toBe(true);
    wrapper.unmount();
  });

  it('changes the profile on Save and not before, and keeps it out of the settings store', async () => {
    const wrapper = await open('performance');
    profileCards()[0]!.click();
    await flushPromises();
    expect(calls('set_app_profile')).toEqual([]);
    expect(document.documentElement.dataset.appProfile).toBe('normal');

    button('Save')!.click();
    await flushPromises();
    expect(onDisk.profile).toBe('light');
    expect(document.documentElement.dataset.appProfile).toBe('light');
    expect(JSON.stringify(useSettingsStore().$state)).not.toContain('modules');
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('saves nothing and stays open when the profile cannot be written', async () => {
    const wrapper = await open('performance');
    diskFails = true;
    profileCards()[0]!.click();
    await flushPromises();
    button('Save')!.click();
    await flushPromises();
    expect(appProfile.value.profile).toBe('normal');
    expect(wrapper.emitted('close')).toBeUndefined();
    expect(toasts.value.map((t) => [t.tone, t.detail])).toEqual([['error', 'The disk is full. Free some space and retry.']]);
    expect(button('Save')!.disabled).toBe(false);
    wrapper.unmount();
  });

  it('leaves the profile alone when something else is saved', async () => {
    const wrapper = await open('performance');
    useSettingsStore().debugMode = false;
    await wrapper.setProps({ isOpen: false });
    await wrapper.setProps({ isOpen: true });
    (wrapper.vm as any).localState.debugMode = true;
    await flushPromises();
    button('Save')!.click();
    await flushPromises();
    expect(useSettingsStore().debugMode).toBe(true);
    expect(calls('set_app_profile')).toEqual([]);
    wrapper.unmount();
  });

  it('offers CG Studio only while that part is on, and Deploy always', async () => {
    let wrapper = await open('graphics');
    expect(button('Open CG Studio')).toBeTruthy();
    wrapper.unmount();

    onDisk.modules.studio = false;
    await loadAppProfile();
    wrapper = await open('graphics');
    expect(button('Open CG Studio')).toBeUndefined();
    expect(button('Deploy templates')).toBeTruthy();
    wrapper.unmount();
  });
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate';
import { flushPromises, mount } from '@vue/test-utils';
import { invoke } from '@tauri-apps/api/core';
import { ask } from '@tauri-apps/plugin-dialog';
import SettingsModal from '../../components/SettingsModal.vue';
import { useSettingsStore } from '../../stores/settings';
import { secrets, startSecrets, type SecretId } from '../secrets';
import { clearToasts, toasts } from '../../lib/toasts';

vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

/** The Rust side: what it keeps, and the key it cannot save. */
let kept: Partial<Record<SecretId, string>>;
let refuses: SecretId | null;

const status = () => ({
  ingestorApiToken: { exists: !!kept.ingestorApiToken, problem: null },
  aiApiKey: { exists: !!kept.aiApiKey, problem: null },
});

/** What Aether 3.x leaves in localStorage. */
const storageOf3x = (keys: Record<string, unknown>) =>
  localStorage.setItem('settings', JSON.stringify({ theme: 'graphite', forkQueueDepth: 3, ...keys }));

/** A start of Aether: a new page over the same localStorage. */
function start() {
  const pinia = createPinia().use(piniaPluginPersistedstate);
  createApp({}).use(pinia);
  setActivePinia(pinia);
  return useSettingsStore();
}

beforeEach(() => {
  localStorage.clear();
  clearToasts();
  kept = {};
  refuses = null;
  secrets.value = status();
  vi.mocked(ask).mockReset();
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args: any) => {
    if (command === 'secrets_status') return status();
    if (command === 'secret_adopt' || command === 'secret_set') {
      if (refuses === args.secret) throw 'Windows said no';
      kept[args.secret as SecretId] = args.value;
      return status();
    }
    if (command === 'secret_delete') {
      delete kept[args.secret as SecretId];
      return status();
    }
    return null;
  });
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the keys of 3.x leave localStorage', () => {
  it('gives both to Rust, then nothing on disk holds them and the rest is as it was', async () => {
    storageOf3x({ ingestorApiToken: ' token-1 ', aiApiKey: 'key-1' });
    const settings = start();
    await startSecrets();
    await flushPromises();
    expect(kept).toEqual({ ingestorApiToken: 'token-1', aiApiKey: 'key-1' });
    expect(localStorage.getItem('settings')).not.toMatch(/token-1|key-1|ingestorApiToken|aiApiKey/);
    expect(settings.forkQueueDepth).toBe(3);
    expect(secrets.value.aiApiKey.exists).toBe(true);
  });

  it('keeps the one that could not be saved, through any other change, and moves it next time', async () => {
    storageOf3x({ ingestorApiToken: 'token-1', aiApiKey: 'key-1' });
    refuses = 'ingestorApiToken';
    const settings = start();
    await startSecrets();
    settings.debugMode = true;
    await flushPromises();
    const stored = JSON.parse(localStorage.getItem('settings')!);
    expect(stored).toMatchObject({ ingestorApiToken: 'token-1', debugMode: true });
    expect(stored).not.toHaveProperty('aiApiKey');

    refuses = null;
    start();
    await startSecrets();
    await flushPromises();
    expect(kept.ingestorApiToken).toBe('token-1');
    expect(localStorage.getItem('settings')).not.toContain('token-1');
  });

  it('does not touch a saved key when 3.x had none, or a value that is no key', async () => {
    kept = { ingestorApiToken: 'saved', aiApiKey: 'saved' };
    storageOf3x({ ingestorApiToken: '', aiApiKey: 'two words' });
    start();
    await startSecrets();
    expect(kept).toEqual({ ingestorApiToken: 'saved', aiApiKey: 'saved' });
  });

  it('does not lose a key when Aether closes before Rust answers', async () => {
    storageOf3x({ aiApiKey: 'key-1' });
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
    const settings = start();
    void startSecrets();
    settings.debugMode = true;
    await flushPromises();
    expect(JSON.parse(localStorage.getItem('settings')!).aiApiKey).toBe('key-1');
  });
});

describe('a key in Settings', () => {
  const field = (id: SecretId) => document.body.querySelector<HTMLInputElement>(`#secret-${id}`)!;
  const button = (text: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  const type = async (id: SecretId, text: string) => {
    field(id).value = text;
    field(id).dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
  };
  const open = async () => {
    start();
    await startSecrets();
    const wrapper = mount(SettingsModal, { props: { isOpen: true, initialSection: 'media' }, attachTo: document.body });
    await flushPromises();
    return wrapper;
  };

  it('is saved with Save, and neither the store nor the screen shows it after that', async () => {
    const wrapper = await open();
    await type('aiApiKey', 'key-1');
    button('Save')!.click();
    await flushPromises();
    expect(kept.aiApiKey).toBe('key-1');
    expect(localStorage.getItem('settings') ?? '').not.toContain('key-1');
    expect(document.body.innerHTML + field('aiApiKey').value).not.toContain('key-1');
    expect(field('aiApiKey').placeholder).toContain('Saved');
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('keeps the dialog open with the text in it when Windows does not save it', async () => {
    const wrapper = await open();
    refuses = 'aiApiKey';
    await type('aiApiKey', 'key-1');
    button('Save')!.click();
    await flushPromises();
    expect(wrapper.emitted('close')).toBeUndefined();
    expect(field('aiApiKey').value).toBe('key-1');
    expect(toasts.value[0]).toMatchObject({ tone: 'error', detail: expect.stringContaining('Windows said no') });
    wrapper.unmount();
  });

  it('refuses text that is not a key, and leaves a saved key alone when nothing is typed', async () => {
    kept.ingestorApiToken = 'saved';
    const wrapper = await open();
    await type('aiApiKey', 'δύο λέξεις');
    expect(button('Save')!.disabled).toBe(true);
    await type('aiApiKey', '');
    expect(button('Save')!.disabled).toBe(true);
    expect(kept.ingestorApiToken).toBe('saved');
    wrapper.unmount();
  });

  it('shows a key that Rust found after the start', async () => {
    (await open()).unmount();
    kept.ingestorApiToken = 'saved';
    const wrapper = mount(SettingsModal, { props: { isOpen: true, initialSection: 'media' }, attachTo: document.body });
    await flushPromises();
    expect(button('Delete')).toBeDefined();
    wrapper.unmount();
  });

  it('is deleted only after a question', async () => {
    kept.ingestorApiToken = 'saved';
    const wrapper = await open();
    vi.mocked(ask).mockResolvedValueOnce(false);
    button('Delete')!.click();
    await flushPromises();
    expect(kept.ingestorApiToken).toBe('saved');
    vi.mocked(ask).mockResolvedValueOnce(true);
    button('Delete')!.click();
    await flushPromises();
    expect(kept.ingestorApiToken).toBeUndefined();
    expect(button('Delete')).toBeUndefined();
    wrapper.unmount();
  });

  it('is never in what the window sends as settings', async () => {
    const app = (await import('node:fs')).readFileSync('src/App.vue', 'utf8');
    const sent = app.slice(app.indexOf('debugEnabled: settings.debugMode'), app.indexOf("invoke('apply_runtime_settings'"));
    expect(sent.length).toBeGreaterThan(100);
    expect(sent).not.toMatch(/token|apiKey/i);
  });
});

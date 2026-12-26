// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { Ref } from 'vue';
import SettingsModal from '../SettingsModal.vue';
import { ask } from '@tauri-apps/plugin-dialog';
import { getActivePlayoutService } from '../../services/playout';
import * as engine from '../../services/casparProcess';

vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn().mockResolvedValue(true), message: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('../../services/casparProcess', async (original) => {
  const { ref } = await import('vue');
  return {
    ...(await original<typeof engine>()),
    stopCasparServer: vi.fn(), restartCasparServer: vi.fn(), startCasparServer: vi.fn(),
    processState: ref('operational'), isPrimaryInstance: ref(true), isStarting: ref(false), isStopping: ref(false),
  };
});

const state = engine.processState as unknown as Ref<string>;
const isStarting = engine.isStarting as Ref<boolean>;
const isStopping = engine.isStopping as Ref<boolean>;
const button = (name: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes(name))!;
let connect: ReturnType<typeof vi.spyOn>;
let wrapper: ReturnType<typeof mount>;

beforeEach(async () => {
  setActivePinia(createPinia());
  state.value = 'operational';
  isStarting.value = false;
  isStopping.value = false;
  vi.mocked(ask).mockResolvedValue(true);
  connect = vi.spyOn(getActivePlayoutService(), 'connect').mockResolvedValue(undefined as never);
  vi.spyOn(getActivePlayoutService(), 'disconnect').mockResolvedValue(undefined as never);
  wrapper = mount(SettingsModal, { props: { isOpen: true }, attachTo: document.body });
  await flushPromises();
  [...document.body.querySelectorAll<HTMLButtonElement>('button.settings-tab-btn')].find((b) => b.textContent?.includes('Playout'))!.click();
  await flushPromises();
});
afterEach(() => { wrapper.unmount(); document.body.innerHTML = ''; vi.restoreAllMocks(); });

it('Stop can be pressed for the whole length of a Restart, and Aether does not connect after it', async () => {
  let done!: () => void;
  vi.mocked(engine.restartCasparServer).mockImplementation(() => { isStarting.value = true; return new Promise((r) => { done = () => { isStarting.value = false; r(); }; }); });
  button('Restart Server').click(); await flushPromises();
  // The old engine has closed and the new one is not there yet.
  state.value = 'stopped'; await flushPromises();
  expect(button('Stop Server').disabled).toBe(false);
  button('Stop Server').click(); await flushPromises();
  expect(engine.stopCasparServer).toHaveBeenCalledWith(false, expect.objectContaining({ disconnect: expect.any(Function) }));
  // What it does first is to disconnect.
  const { disconnect } = getActivePlayoutService();
  expect(disconnect).not.toHaveBeenCalled();
  await vi.mocked(engine.stopCasparServer).mock.lastCall![1]!.disconnect();
  expect(disconnect).toHaveBeenCalledTimes(1);
  done(); await flushPromises();
  expect(connect).not.toHaveBeenCalled();
  expect(button('Stop Server').disabled).toBe(true);
});

it('does not connect either while that Stop still closes the new engine', async () => {
  vi.mocked(engine.restartCasparServer).mockImplementation(async () => { state.value = 'starting'; isStopping.value = true; });
  button('Restart Server').click(); await flushPromises();
  expect(connect).not.toHaveBeenCalled();
});

it('a Restart without a Stop connects', async () => {
  vi.mocked(engine.restartCasparServer).mockResolvedValue(undefined);
  button('Restart Server').click(); await flushPromises();
  expect(connect).toHaveBeenCalledTimes(1);
});

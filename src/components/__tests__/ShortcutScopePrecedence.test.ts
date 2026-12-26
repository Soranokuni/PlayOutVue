// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useRundownStore } from '../../stores/rundown';
import {
  useOperatorShortcuts,
  classifyActiveScope,
  activeModalName,
  resetShortcutsMountedStateForTesting
} from '../../composables/useOperatorShortcuts';
import { commandRegistry } from '../../services/commandRegistry';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import BaseModal from '../ui/BaseModal.vue';
import DeckLinkWizard from '../DeckLinkWizard.vue';
import CasparConfigModal from '../CasparConfigModal.vue';

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask }));

/**
 * Audit T1-9: text inputs inside modal / trimmer containers must classify as
 * `text-input`, and global rundown shortcuts (Ctrl+Z, F8, Delete) must never
 * fire while the operator is typing in a dialog field.
 */
describe('T1-9 · shortcut scope precedence for inputs inside dialogs', () => {
  let store: ReturnType<typeof useRundownStore>;
  let shortcuts: ReturnType<typeof useOperatorShortcuts>;

  beforeEach(() => {
    resetShortcutsMountedStateForTesting();
    setActivePinia(createPinia());
    store = useRundownStore();
    activeModalName.value = null;
    document.body.innerHTML = '';
    commandRegistry.setConfirmationHandler(async () => true);
    shortcuts = useOperatorShortcuts();
    shortcuts.mountShortcuts();
  });

  afterEach(() => {
    shortcuts.unmountShortcuts();
    resetShortcutsMountedStateForTesting();
    activeModalName.value = null;
    document.body.innerHTML = '';
    commandRegistry.setConfirmationHandler(null);
  });

  const mountInputInside = (scopeAttr: string) => {
    document.body.innerHTML = `
      <div data-command-scope="${scopeAttr}">
        <input id="field" type="text" />
      </div>`;
    const input = document.getElementById('field') as HTMLInputElement;
    input.focus();
    return input;
  };

  const key = (init: KeyboardEventInit) =>
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

  it('classifies an input inside a modal container as text-input', () => {
    mountInputInside('modal');
    expect(classifyActiveScope()).toBe('text-input');
  });

  it('classifies an input inside the trimmer as text-input', () => {
    mountInputInside('trimmer');
    expect(classifyActiveScope()).toBe('text-input');
  });

  it('still classifies a non-input element inside a modal as modal', () => {
    document.body.innerHTML = `<div data-command-scope="modal"><button id="b">x</button></div>`;
    (document.getElementById('b') as HTMLButtonElement).focus();
    expect(classifyActiveScope()).toBe('modal');
  });

  it('Ctrl+Z inside a modal input does not undo the rundown', async () => {
    store.addItem({ filename: 'Clip 1', type: 'video', path: '/1.mp4', duration: 10 } as any);
    const undoSpy = vi.spyOn(store, 'undo');
    mountInputInside('modal');

    key({ key: 'z', ctrlKey: true });
    await Promise.resolve();

    expect(undoSpy).not.toHaveBeenCalled();
    expect(store.activeItems.length).toBe(1);
  });

  it('Ctrl+Z from a non-input element inside a modal does not undo either', async () => {
    store.addItem({ filename: 'Clip 1', type: 'video', path: '/1.mp4', duration: 10 } as any);
    const undoSpy = vi.spyOn(store, 'undo');
    document.body.innerHTML = `<div data-command-scope="modal"><button id="b">x</button></div>`;
    (document.getElementById('b') as HTMLButtonElement).focus();

    key({ key: 'z', ctrlKey: true });
    await Promise.resolve();

    expect(undoSpy).not.toHaveBeenCalled();
  });

  it('F8 inside a modal does not execute the library append command', async () => {
    const execSpy = vi.spyOn(commandRegistry, 'execute');
    document.body.innerHTML = `<div data-command-scope="modal"><button id="b">x</button></div>`;
    (document.getElementById('b') as HTMLButtonElement).focus();

    key({ key: 'F8', code: 'F8' });
    await Promise.resolve();

    expect(execSpy).not.toHaveBeenCalledWith('library.appendSelected', expect.anything());
  });

  it('Escape closes the dialog on top, one at a time, and leaves the selection behind it', async () => {
    store.selectedItemId = 'row';
    const open = (title: string) => mount(BaseModal, { props: { open: true, title }, slots: { default: '<button>Go</button>' }, attachTo: document.body });
    const [below, above] = [open('below'), open('above')];
    await nextTick();
    // From inside a dialog, and with focus nowhere.
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(above.emitted('close')).toHaveLength(1);
    expect(below.emitted('close')).toBeUndefined();
    await above.setProps({ open: false });
    (document.activeElement as HTMLElement).blur();
    key({ key: 'Escape' });
    expect(below.emitted('close')).toHaveLength(1);
    expect(store.selectedItemId).toBe('row');
    below.unmount();
    above.unmount();
    key({ key: 'Escape' });
    expect(store.selectedItemId).toBeNull();
  });

  const openDialog = (props: Record<string, unknown> = {}) => mount(BaseModal, { props: { open: true, title: 'dialog', ...props }, slots: { default: '<button>Go</button>' }, attachTo: document.body });
  /** From inside the dialog, and with focus nowhere. */
  const escape = (from: 'inside' | 'nowhere', repeat = false) => {
    if (from === 'nowhere') (document.activeElement as HTMLElement | null)?.blur?.();
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat, bubbles: true, cancelable: true }));
  };

  it.each(['inside', 'nowhere'] as const)('Escape that is held down closes one dialog, and the selection stays (%s)', async (from) => {
    store.selectedItemId = 'row';
    const below = openDialog();
    const above = openDialog();
    await nextTick();
    escape(from);
    expect(above.emitted('close')).toHaveLength(1);
    await above.setProps({ open: false });
    for (let i = 0; i < 5; i++) escape(from, true);
    expect(below.emitted('close')).toBeUndefined();
    escape(from);
    expect(below.emitted('close')).toHaveLength(1);
    await below.setProps({ open: false });
    for (let i = 0; i < 5; i++) escape(from, true);
    expect(store.selectedItemId).toBe('row');
    below.unmount();
    above.unmount();
  });

  it('Escape that is still held when a dialog gives the focus back to a field does not close that dialog', async () => {
    const below = mount(BaseModal, { props: { open: true, title: 'below' }, slots: { default: '<input type="text" />' }, attachTo: document.body });
    await nextTick();
    document.querySelector<HTMLElement>('.modal-panel input')!.focus();
    escape('inside', true);
    expect(below.emitted('close')).toBeUndefined();
    below.unmount();
  });

  it.each([['wizard', DeckLinkWizard], ['configurator', CasparConfigModal]] as const)('Escape in the %s does not close Settings under it, or the entries with it', async (_, component) => {
    store.selectedItemId = 'row';
    const settings = openDialog();
    await nextTick();
    const above = mount(component as typeof CasparConfigModal, { props: { isOpen: true, initialPath: '' }, attachTo: document.body });
    await nextTick();
    escape('nowhere');
    expect(settings.emitted('close')).toBeUndefined();
    expect(above.emitted('close')).toBeUndefined();
    expect(store.selectedItemId).toBe('row');
    above.unmount();
    escape('nowhere');
    expect(settings.emitted('close')).toHaveLength(1);
    settings.unmount();
  });

  it.each(['inside', 'nowhere'] as const)('a second Escape before the answer does not ask again (%s)', async (from) => {
    ask.mockReset();
    let answer!: (yes: boolean) => void;
    ask.mockImplementation(() => new Promise<boolean>((done) => { answer = done; }));
    const dialog = openDialog({ dirty: true });
    await nextTick();
    escape(from);
    escape(from);
    expect(ask).toHaveBeenCalledTimes(1);
    answer(false);
    await new Promise((done) => setTimeout(done));
    expect(dialog.emitted('close')).toBeUndefined();
    // The operator goes on, and closes it later.
    escape(from);
    expect(ask).toHaveBeenCalledTimes(2);
    answer(true);
    await new Promise((done) => setTimeout(done));
    expect(dialog.emitted('close')).toHaveLength(1);
    dialog.unmount();
  });

  it('Escape inside an input blurs it without stopping propagation', () => {
    const input = mountInputInside('modal');
    let reachedTarget = false;
    input.addEventListener('keydown', () => {
      reachedTarget = true;
    });
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    expect(reachedTarget).toBe(true);
    expect(document.activeElement).not.toBe(input);
  });
});

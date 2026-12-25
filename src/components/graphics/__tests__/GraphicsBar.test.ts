// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import * as mock from '../../../dev/graphicsMock';
import { ARM_MS, DOUBLE_CLICK_MS } from '../../../composables/useGraphicsBar';
import { setGraphicsBarView } from '../../../composables/graphicsBarControl';
import { activeModalName, resetShortcutsMountedStateForTesting, useOperatorShortcuts } from '../../../composables/useOperatorShortcuts';
import { useSettingsStore } from '../../../stores/settings';
import { useRundownStore } from '../../../stores/rundown';
import { updateGraphic } from '../../../services/graphicsBank';
import { clearToasts, runToastAction, toasts } from '../../../lib/toasts';
import ToastHost from '../../ui/ToastHost.vue';
import GraphicsBar from '../GraphicsBar.vue';

enableAutoUnmount(afterEach);

/** As in the app: the keys, and the bar only while it is open. */
const Screen = defineComponent({
  setup() {
    useOperatorShortcuts();
    const settings = useSettingsStore();
    return () => h('div', settings.graphicsBarView === 'closed' ? [] : [h(GraphicsBar)]);
  },
});

const settle = async () => {
  await flushPromises();
  await nextTick();
};
/** Longer than a double click. */
const wait = async (ms = DOUBLE_CLICK_MS) => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

const orders = () => mock.calls.filter((command) => /^graphics_(take|down|all_down)$/.test(command));

describe('the graphics bar', () => {
  let screen: VueWrapper;
  const card = (n: number) => screen.get(`[data-graphic-id]:nth-of-type(${n})`);
  const state = (n: number) => {
    const classes = card(n).classes();
    return classes.includes('is-onair') ? 'on air' : classes.includes('is-armed') ? 'armed' : '';
  };
  const click = async (n: number) => {
    await card(n).trigger('click', { detail: 1 });
    await settle();
  };
  /** What a browser makes of Enter or Space on a button. */
  const pressCard = async (n: number) => {
    await card(n).trigger('click', { detail: 0 });
    await settle();
  };
  const key = async (code: string, init: KeyboardEventInit = {}, on: Element = document.body) => {
    const letter = code.replace(/^(Digit|Key)/, '').toLowerCase();
    const event = new KeyboardEvent('keydown', { code, key: letter, ctrlKey: true, bubbles: true, cancelable: true, ...init });
    on.dispatchEvent(event);
    await settle();
    return event;
  };
  const escape = () => key('Escape', { key: 'Escape', ctrlKey: false });
  const take = async (n: number) => {
    await click(n);
    await wait();
    await click(n);
    await wait();
  };

  const open = async (view: 'closed' | 'names' | 'pictures' = 'pictures') => {
    useSettingsStore().graphicsBarView = view;
    screen = mount(Screen, { attachTo: document.body });
    await settle();
    await settle();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IntersectionObserver', undefined);
    localStorage.clear();
    setActivePinia(createPinia());
    resetShortcutsMountedStateForTesting();
    activeModalName.value = null;
    mock.start();
    mock.engine(true);
    mock.calls.length = 0;
  });
  afterEach(() => {
    clearToasts();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the favourites by their number, with names as they are and where each one stands', async () => {
    await open();
    expect(screen.findAll('[data-graphic-id] .gb-name-text').map((name) => name.text())).toEqual([
      'Πρωινή παρέα · σήμα',
      'Άννα Παραδείγματος · παρουσίαση',
      'Στη συνέχεια · Το παλιό καράβι',
      'Έκτακτη είδηση',
    ]);
    // The corner stands under the rating, not in the corner.
    expect(screen.findAll('.gb-place-text').map((place) => place.text())).toEqual(['Κάτω από το σήμα', 'Τίτλος κάτω', 'Τίτλος κάτω', 'Ταινία κάτω']);
    expect(card(2).find('.picture-screen').text()).toContain('Άννα Παραδείγματος');
  });

  describe('on air only by decision', () => {
    it('the first click arms, the second takes, and a click on what is on air takes it off', async () => {
      await open();
      await click(1);
      expect(state(1)).toBe('armed');
      expect(card(1).text()).toContain('ΞΑΝΑ ΓΙΑ ΑΕΡΑ');
      expect(orders()).toEqual([]);
      await wait();
      await click(1);
      expect(state(1)).toBe('on air');
      expect(orders()).toEqual(['graphics_take']);
      await wait();
      await click(1);
      expect(state(1)).toBe('');
      expect(orders()).toEqual(['graphics_take', 'graphics_down']);
    });

    it('a double click is one decision', async () => {
      await open();
      await click(1);
      await wait(150);
      await click(1);
      expect([state(1), orders()]).toEqual(['armed', []]);
      await wait();
      await click(1);
      await wait(150);
      await click(1);
      expect([state(1), orders()]).toEqual(['on air', ['graphics_take']]);
    });

    it('Enter and Space on a card arm it and never take it, however long they are held', async () => {
      await open();
      for (let i = 0; i < 20; i += 1) {
        await pressCard(1);
        await wait(400);
      }
      expect(orders()).toEqual([]);
      await click(1);
      await wait();
      if (state(1) === 'armed') await click(1);
      expect(state(1)).toBe('on air');
      await wait();
      await pressCard(1);
      expect(orders()).toEqual(['graphics_take']);
    });

    it('is disarmed after 6 s, by Escape, by another card, and when the bar closes', async () => {
      await open();
      await click(1);
      await wait(ARM_MS - 1);
      expect(state(1)).toBe('armed');
      await wait(1);
      expect(state(1)).toBe('');

      const rundown = useRundownStore();
      rundown.addItem({ name: 'x', type: 'video', path: 'x.mxf', duration: 1 } as any);
      rundown.selectedItemId = rundown.activeItems[0]!.id;
      await click(1);
      await escape();
      expect(state(1)).toBe('');
      // This Escape was for the graphic; the next one is for the row.
      expect(rundown.selectedItemId).not.toBeNull();
      await escape();
      expect(rundown.selectedItemId).toBeNull();

      await click(1);
      await click(2);
      expect([state(1), state(2)]).toEqual(['', 'armed']);

      setGraphicsBarView('closed');
      await settle();
      setGraphicsBarView('pictures');
      await wait();
      expect(state(2)).toBe('');
      await click(2);
      expect(orders()).toEqual([]);
    });

    it('is disarmed when the graphic changes in the bank, and not when another one does', async () => {
      await open();
      await click(1);
      await updateGraphic('mock-none', { name: 'x' }).catch(() => {});
      await settle();
      expect(state(1)).toBe('armed');
      await updateGraphic(card(1).attributes('data-graphic-id')!, { name: 'Άλλο όνομα' });
      await settle();
      expect(state(1)).toBe('');
      expect(card(1).text()).toContain('Άλλο όνομα');
    });

    it('says what it replaces before the second click, and is disarmed if that changes', async () => {
      await open();
      await take(2);
      await click(3);
      expect(card(3).get('.gb-replaces').text()).toBe('Βγάζει το «Άννα Παραδείγματος · παρουσίαση»');
      // Another layer: nothing to replace.
      await click(4);
      expect(card(4).find('.gb-replaces').exists()).toBe(false);
      await click(3);
      await screen.get('.gb-chip').trigger('click', { detail: 1 });
      await wait();
      expect(state(3)).toBe('');
    });
  });

  describe('the shortcuts', () => {
    it('Ctrl+1 to 4 arm and take in the same way, and a held key counts once', async () => {
      await open();
      const event = await key('Digit1');
      expect(event.defaultPrevented).toBe(true);
      expect(state(1)).toBe('armed');
      await wait();
      for (let i = 0; i < 10; i += 1) await key('Digit1', { repeat: true });
      expect(orders()).toEqual([]);
      await key('Digit1');
      expect(state(1)).toBe('on air');
      await wait();
      await key('Digit1', { repeat: true });
      expect(orders()).toEqual(['graphics_take']);
    });

    it('Ctrl+1 with the bar closed opens it with that one armed, also when it is pressed twice', async () => {
      await open('closed');
      await key('Digit1');
      await key('Digit1');
      await settle();
      expect(state(1)).toBe('armed');
      expect(orders()).toEqual([]);
    });

    it('Ctrl+G opens and closes with the view it had, also on a Greek keyboard', async () => {
      await open('closed');
      const settings = useSettingsStore();
      await key('KeyG', { key: 'γ' });
      expect(settings.graphicsBarView).toBe('pictures');
      setGraphicsBarView('names');
      await key('KeyG');
      expect(settings.graphicsBarView).toBe('closed');
      await key('KeyG', { repeat: true });
      expect(settings.graphicsBarView).toBe('closed');
      await key('KeyG');
      expect(settings.graphicsBarView).toBe('names');
    });

    it('Ctrl+0 takes off all graphics of the bar and sends nothing else, also with the bar closed', async () => {
      await open();
      await take(1);
      await take(2);
      await take(4);
      expect(screen.findAll('.gb-chip')).toHaveLength(3);
      setGraphicsBarView('closed');
      await settle();
      mock.calls.length = 0;
      await key('Digit0');
      expect(mock.calls).toEqual(['graphics_all_down']);
      expect(toasts.value.at(-1)?.detail).toBe('Ήταν 3 γραφικά. Λογότυπο και σήμα έμειναν.');
    });

    it('do nothing while typing, in a dialog, or in the trimmer', async () => {
      await open();
      const keys = ['Digit0', 'Digit1', 'KeyG'];
      const nothingHappens = async (where: string) => {
        mock.calls.length = 0;
        for (const code of keys) await key(code, {}, document.activeElement ?? document.body);
        expect(mock.calls, where).toEqual([]);
        expect(screen.findAll('.is-armed'), where).toHaveLength(0);
        expect(useSettingsStore().graphicsBarView, where).toBe('pictures');
      };

      const search = screen.get<HTMLInputElement>('.gb-search').element;
      search.focus();
      await nothingHappens('typing');
      search.blur();

      for (const modal of ['inspector', 'command-palette', 'trimmer']) {
        activeModalName.value = modal;
        await nothingHappens(modal);
      }
      activeModalName.value = null;

      // Settings and others are only in the page, and focus can be outside of them.
      const dialog = document.createElement('div');
      dialog.setAttribute('aria-modal', 'true');
      document.body.append(dialog);
      await nothingHappens('dialog');
      dialog.remove();
      await key('Digit1');
      expect(state(1)).toBe('armed');
    });

    it('with focus on a card, Delete is not for the row that is selected in the list', async () => {
      await open();
      const rundown = useRundownStore();
      rundown.addItem({ name: 'x', type: 'video', path: 'x.mxf', duration: 1 } as any);
      rundown.selectedItemId = rundown.activeItems[0]!.id;
      const element = card(1).element as HTMLElement;
      element.focus();
      const event = await key('Delete', { key: 'Delete', ctrlKey: false }, element);
      expect(event.defaultPrevented).toBe(false);
      expect(rundown.activeItems).toHaveLength(1);
    });
  });

  describe('when it fails', () => {
    it('a take that failed says why, and the card is not on air', async () => {
      await open();
      mock.fail('CasparCG did not find the graphics page.');
      await take(1);
      expect(state(1)).toBe('');
      expect(screen.findAll('.gb-chip')).toHaveLength(0);
      expect(toasts.value.at(-1)).toMatchObject({ tone: 'error', message: 'Δεν βγήκε στον αέρα: Πρωινή παρέα · σήμα', detail: 'CasparCG did not find the graphics page.' });
    });

    it('a down that failed says why, and what is still up still says so', async () => {
      await open();
      await take(1);
      mock.fail('CasparCG did not answer: timeout');
      await click(1);
      expect(toasts.value.at(-1)).toMatchObject({ tone: 'error', detail: 'CasparCG did not answer: timeout' });
      expect(state(1)).toBe('on air');
    });

    it('never says on air while there is no engine', async () => {
      await open();
      mock.play('12');
      await take(1);
      expect(screen.get('[data-testid="graphics-now"]').text()).toContain('Σήμα 12');
      mock.engine(false);
      await settle();
      expect(state(1)).toBe('');
      const now = screen.get('[data-testid="graphics-now"]').text();
      expect(now).toBe('Ο CasparCG δεν είναι συνδεδεμένος');
      await take(1);
      expect(state(1)).toBe('');
      mock.engine(true);
      await settle();
      expect(state(1)).toBe('on air');
    });

    it('says that the bank cannot be read, still takes off what is on air, and tries again', async () => {
      await open();
      await take(1);
      mock.bankReadable(false);
      await settle();
      expect(screen.get('.gb-problem').text()).toContain('read-only');
      await screen.get('.gb-chip').trigger('click', { detail: 1 });
      await wait();
      expect(screen.findAll('.gb-chip')).toHaveLength(0);
      mock.bankReadable(true);
      await settle();
      expect(screen.findAll('[data-graphic-id]')).toHaveLength(4);
    });
  });

  describe('the undo', () => {
    it('of a replacement brings the earlier one back, and does not work with the keyboard', async () => {
      await open();
      const host = mount(ToastHost, { attachTo: document.body });
      await take(2);
      await take(3);
      const button = () => [...document.querySelectorAll<HTMLElement>('.toast-action')].at(-1)!;
      button().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      await settle();
      expect([state(2), state(3)]).toEqual(['', 'on air']);
      button().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      await settle();
      expect([state(2), state(3)]).toEqual(['on air', '']);
      host.unmount();
    });

    it('does not touch what came to the same place since', async () => {
      await open();
      await take(2);
      const first = toasts.value.at(-1)!.id;
      await take(3);
      runToastAction(first);
      await settle();
      expect(state(3)).toBe('on air');
      expect(toasts.value.at(-1)?.message).toBe('Η αναίρεση δεν έγινε');

      await click(3);
      const lowered = toasts.value.at(-1)!.id;
      await wait();
      await take(2);
      runToastAction(lowered);
      await settle();
      expect([state(2), state(3)]).toEqual(['on air', '']);
    });
  });

  it('a change of language asks the engine nothing and keeps every element, picture and name', async () => {
    await open();
    await take(1);
    await click(2);
    const before = [...screen.element.querySelectorAll('.gb, .gb-card, .picture-screen > *')];
    mock.calls.length = 0;
    useSettingsStore().locale = 'en';
    await settle();
    expect(mock.calls).toEqual([]);
    const after = [...screen.element.querySelectorAll('.gb, .gb-card, .picture-screen > *')];
    expect(after.length).toBeGreaterThan(8);
    expect(after.every((element, i) => element === before[i])).toBe(true);
    expect([state(1), state(2)]).toEqual(['on air', 'armed']);
    expect(card(1).text()).toContain('ON AIR');
    expect(card(2).text()).toContain('AGAIN TO AIR');
    expect(card(2).get('.gb-name-text').text()).toBe('Άννα Παραδείγματος · παρουσίαση');
    expect(screen.findAll('.segment').map((folder) => folder.text())).toEqual(['Favourites', 'Ειδήσεις', 'Εκπομπές', 'Πρόγραμμα', 'Τίτλοι', 'No folder']);
  });

  it('after it closes there is no timer, and it hears and reads nothing', async () => {
    useRundownStore();
    const timers = vi.getTimerCount();
    await open();
    await click(1);
    expect(vi.getTimerCount()).toBe(timers + 1);
    setGraphicsBarView('closed');
    await settle();
    expect(vi.getTimerCount()).toBe(timers);
    mock.calls.length = 0;
    mock.bankReadable(true);
    await settle();
    expect(mock.calls).toEqual([]);
  });

  it('with names only it reads one graphic, the armed one, and shows it above the bar', async () => {
    await open('names');
    expect(mock.calls).not.toContain('bank_get');
    expect(screen.find('[data-testid="graphic-preview"]').exists()).toBe(false);
    await click(2);
    expect(mock.calls.filter((command) => command === 'bank_get')).toHaveLength(1);
    expect(screen.get('[data-testid="graphic-preview"]').text()).toContain('Παρουσίαση');
  });

  it('finds without accents, and says so when nothing is found', async () => {
    await open();
    await screen.get('.gb-search').setValue('ΝΙΚΟΣ μουσικος');
    expect(screen.findAll('[data-graphic-id]')).toHaveLength(1);
    await screen.get('.gb-search').setValue('τίποτα τέτοιο');
    expect(screen.get('.gb-nothing').text()).toBe('Δεν βρέθηκε γραφικό με αυτό το όνομα.');
  });

  describe('the form for a new graphic', () => {
    const field = <T extends HTMLElement = HTMLInputElement>(id: string) => document.querySelector<T>(`[data-testid="form-${id}"]`)!;
    const type = async (id: string, value: string) => {
      field(id).value = value;
      field(id).dispatchEvent(new Event('input'));
      await settle();
    };
    beforeEach(async () => {
      await open();
      await screen.get('.gb-new').trigger('click');
      await settle();
    });

    it('saves to the bank and sends nothing to air', async () => {
      expect(field<HTMLButtonElement>('save').disabled).toBe(true);
      await type('title', 'Μια νέα κυρία');
      await type('folder', 'Τίτλοι');
      expect(document.querySelector('.gf-picture')!.textContent).toContain('Μια νέα κυρία');
      field('save').click();
      await settle();
      await settle();
      expect(orders()).toEqual([]);
      expect(document.querySelector('.gf')).toBeNull();
      expect(screen.text()).toContain('Μια νέα κυρία');
      expect(screen.findAll('.is-armed')).toHaveLength(0);
    });

    it('warns about a colour that white text is hard to read on, and still saves', async () => {
      await type('title', 'x');
      expect(field('hard-to-read')).toBeNull();
      await type('color', '#ffff66');
      expect(field('hard-to-read')).not.toBeNull();
      expect(field<HTMLButtonElement>('save').disabled).toBe(false);
      await type('color', '#702177');
      expect(field('hard-to-read')).toBeNull();
    });

    it('stops the shortcuts, and closes with Escape', async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      mock.calls.length = 0;
      await key('Digit1');
      await key('Digit0');
      expect(mock.calls).toEqual([]);
      await escape();
      expect(document.querySelector('.gf')).toBeNull();
      expect(activeModalName.value).toBeNull();
    });
  });
});

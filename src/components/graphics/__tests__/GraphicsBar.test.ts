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
import * as graphicsAir from '../../../services/graphicsAir';
import { updateGraphic } from '../../../services/graphicsBank';
import { clearToasts, runToastAction, showToast, toasts } from '../../../lib/toasts';
import { lowerAllFromAir } from '../../../composables/graphicsAirActions';
import { tooltipTextOf } from '../../../lib/tooltip';
import ToastHost from '../../ui/ToastHost.vue';
import GraphicsBar from '../GraphicsBar.vue';

enableAutoUnmount(afterEach);

/** As in the app: the keys, the button of the header, and the bar only while it is open. */
const Screen = defineComponent({
  setup() {
    useOperatorShortcuts();
    const settings = useSettingsStore();
    return () => h('div', [h('button', { class: 'rw-graphics-toggle-btn' }), settings.graphicsBarView === 'closed' ? null : h(GraphicsBar)]);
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
    expect(screen.findAll('.gb-place-text').map((place) => place.text())).toEqual(['Κάτω από σήμα', 'Τίτλος κάτω', 'Τίτλος κάτω', 'Τίτλος κάτω']);
    expect(tooltipTextOf(card(1).element)).toBe('Πρωινή παρέα · σήμα\nΠάνω δεξιά, κάτω από τη θέση του σήματος ηλικίας');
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
      expect(card(3).get('.gb-replaces').text()).toBe('Βγάζει το «Άννα Παραδείγματος»');
      expect(tooltipTextOf(card(3).element)).toContain('Βγάζει το «Άννα Παραδείγματος · παρουσίαση»');
      // Breaking news has a layer of its own, but stands in the same place.
      await click(4);
      expect(card(4).get('.gb-replaces').text()).toBe('Βγάζει το «Άννα Παραδείγματος»');
      // The corner is another place: nothing to replace.
      await click(1);
      expect(card(1).find('.gb-replaces').exists()).toBe(false);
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

    it('Ctrl+3 with the bar closed stays armed when the first list of what is on air comes late, and says what goes', async () => {
      await open();
      await take(2);
      setGraphicsBarView('closed');
      await settle();
      mock.delayAir(1000);
      await key('Digit3');
      await settle();
      expect(state(3)).toBe('armed');
      expect(card(3).find('.gb-replaces').exists()).toBe(false);
      await wait(1000);
      expect(state(3)).toBe('armed');
      expect(card(3).get('.gb-replaces').text()).toBe('Βγάζει το «Άννα Παραδείγματος»');
      // The second list is a change.
      await screen.get('.gb-chip').trigger('click', { detail: 1 });
      await settle();
      expect(state(3)).toBe('');
    });

    it('Ctrl+1 says that the graphics cannot be read, with the bar open or closed', async () => {
      mock.bankReadable(false);
      for (const view of ['pictures', 'closed'] as const) {
        await open(view);
        await key('Digit1');
        await settle();
        expect(toasts.value).toHaveLength(1);
        expect(toasts.value[0]).toMatchObject({ tone: 'error', message: 'Η τράπεζα γραφικών δεν διαβάζεται. Ό,τι είναι στον αέρα μένει.' });
        // The reason is technical, and not in the language of the screen.
        expect(toasts.value[0]!.detail).toBeUndefined();
        expect(toasts.value[0]!.hint).toContain('read-only');
        clearToasts();
        screen.unmount();
      }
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
      expect(screen.findAll('.gb-chip')).toHaveLength(2);
      setGraphicsBarView('closed');
      await settle();
      mock.calls.length = 0;
      await key('Digit0');
      expect(mock.calls).toEqual(['graphics_all_down']);
      expect(toasts.value.at(-1)?.detail).toBe('Ήταν 2 γραφικά. Λογότυπο και σήμα έμειναν.');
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
      expect(toasts.value.at(-1)).toMatchObject({ tone: 'error', message: 'Δεν βγήκε στον αέρα: Πρωινή παρέα', hint: 'Πρωινή παρέα · σήμα', detail: 'CasparCG did not find the graphics page.' });
    });

    const lost = (n: number) => ({
      message: 'CasparCG did not answer: timeout',
      waiting: { id: card(n).attributes('data-graphic-id'), name: 'Κάτι που περιμένει', layer: 36, version: 1, since: Date.now(), kind: 'lower_third', title: 'x' },
    });
    const waiting = () => toasts.value.find((toast) => toast.message === 'Δεν βγήκε ακόμα: Κάτι που περιμένει');

    it('a take whose answer was lost says that it still comes, and can be cancelled from there', async () => {
      await open();
      mock.fail(lost(2));
      await take(2);
      expect(state(2)).toBe('');
      expect(toasts.value).toEqual([waiting()]);
      const toast = waiting()!;
      expect(toast).toMatchObject({ tone: 'warning', action: { label: 'Κάτω' } });
      expect(toast.detail).toContain('timeout Θα βγει στον επόμενο έλεγχο');
      expect(toast.detail).toContain('Το «Κάτω» το ακυρώνει');
      mock.calls.length = 0;
      runToastAction(toast.id);
      await settle();
      expect(mock.calls.filter((command) => command.startsWith('graphics_'))).toEqual(['graphics_cancel']);
      expect(toasts.value).toMatchObject([{ tone: 'info', message: 'Κατέβηκε: Κάτι που περιμένει' }]);
    });

    it('a cancel that comes too late says so', async () => {
      await open();
      mock.fail(lost(2));
      await take(2);
      mock.takePlaceOfWaiting();
      runToastAction(waiting()!.id);
      await settle();
      expect(toasts.value).toMatchObject([{ message: 'Δεν κατέβηκε: Κάτι που περιμένει', detail: 'Στο μεταξύ άλλαξε κάτι στην ίδια θέση.' }]);
    });

    it.each([
      ['another graphic', (failure: ReturnType<typeof lost>) => (failure.waiting.id = 'another')],
      ['an earlier version', (failure: ReturnType<typeof lost>) => (failure.waiting.version = 7)],
    ])('a take that fails while %s waits says both, with the reason', async (_what, change) => {
      await open();
      const failure = lost(1);
      change(failure);
      mock.fail(failure);
      await take(1);
      expect(toasts.value).toHaveLength(2);
      expect(toasts.value).toContainEqual(expect.objectContaining({ tone: 'error', message: 'Δεν βγήκε στον αέρα: Πρωινή παρέα', detail: failure.message }));
      expect(waiting()).toBeTruthy();
    });

    it('the message goes when it is on air, when another one takes its place, and when its place is emptied', async () => {
      await open();
      const waits = async () => {
        mock.fail(lost(2));
        await take(2);
        expect(waiting()).toBeTruthy();
      };
      await waits();
      await take(1); // The corner: another place.
      expect(waiting()).toBeTruthy();
      await take(3);
      expect(waiting()).toBeUndefined();
      await waits();
      await lowerAllFromAir();
      expect(waiting()).toBeUndefined();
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
      expect(screen.get('.gb-problem span').text()).toBe('Η τράπεζα γραφικών δεν διαβάζεται. Ό,τι είναι στον αέρα μένει.');
      expect(tooltipTextOf(screen.get('.gb-problem span').element)).toContain('read-only');
      await screen.get('.gb-chip').trigger('click', { detail: 1 });
      await wait();
      expect(screen.findAll('.gb-chip')).toHaveLength(0);
      mock.bankReadable(true);
      await settle();
      expect(screen.findAll('[data-graphic-id]')).toHaveLength(4);
    });
  });

  it('a take that did not lower the other graphic warns, and both are on air', async () => {
    await open();
    await take(2);
    mock.stick();
    await take(4);
    expect([state(2), state(4)]).toEqual(['on air', 'on air']);
    expect(toasts.value[0]).toMatchObject({
      tone: 'warning',
      message: 'Στον αέρα: Έκτακτη είδηση',
      detail: '«Άννα Παραδείγματος» δεν κατέβηκε και ίσως το σκεπάζει.',
      hint: 'Στον αέρα: Έκτακτη είδηση\n«Άννα Παραδείγματος · παρουσίαση» δεν κατέβηκε και ίσως το σκεπάζει.',
    });

    // The same from an undo, in the other language.
    useSettingsStore().locale = 'en';
    await key('Digit0');
    await take(4);
    await click(4);
    await wait();
    const lowered = toasts.value[0]!.action!;
    vi.spyOn(graphicsAir, 'takeGraphic').mockResolvedValueOnce({ graphic: { id: 'x', name: 'Breaking' } as any, replaced: [], stillUp: { layer: 36, graphic: null } });
    lowered.run();
    await settle();
    expect(toasts.value[0]).toMatchObject({ tone: 'warning', message: 'On air: Breaking', detail: 'The previous one did not come down and may cover it.' });
    vi.restoreAllMocks();
  });

  describe('the focus', () => {
    const header = () => screen.get('.rw-graphics-toggle-btn').element as HTMLElement;
    const focused = () => document.activeElement as HTMLElement;
    const toastButton = (kind: 'action' | 'dismiss') => document.querySelector<HTMLElement>(`.toast-${kind}`)!;

    it('goes to the button of the header when the bar closes with it', async () => {
      await open();
      (card(2).element as HTMLElement).focus();
      await key('KeyG');
      expect(focused()).toBe(header());
      // The key that closed it, still down, does not open it again.
      expect((await key('Enter', { key: 'Enter', ctrlKey: false, repeat: true }, focused())).defaultPrevented).toBe(true);
      await key('KeyG');
      await settle();
      const close = screen.get('.gb-close');
      (close.element as HTMLElement).focus();
      await close.trigger('click', { detail: 0 });
      await settle();
      expect(useSettingsStore().graphicsBarView).toBe('closed');
      expect(focused()).toBe(header());
    });

    it('stays where it is when the bar closes without it', async () => {
      await open();
      const elsewhere = document.createElement('button');
      document.body.append(elsewhere);
      elsewhere.focus();
      await key('KeyG');
      expect(focused()).toBe(elsewhere);
      elsewhere.remove();
      await key('KeyG');
      await key('KeyG');
      expect(focused()).toBe(document.body);
    });

    it('goes back to where it was after Undo, after Dismiss, when the time is up and when another message comes', async () => {
      await open();
      mount(ToastHost, { attachTo: document.body });
      const from = card(1).element as HTMLElement;
      const ways: Array<[string, () => unknown]> = [
        ['undo', () => toastButton('action').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))],
        ['dismiss', () => toastButton('dismiss').click()],
        ['time', () => wait(9000)],
        ['another', () => showToast('x', 'info', { subject: 'graphic' })],
      ];
      for (const [way, leave] of ways) {
        await take(2);
        from.focus();
        toastButton('action').focus();
        // The window goes away and comes back.
        toastButton('action').dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: null }));
        await leave();
        await settle();
        expect(focused(), way).toBe(from);
        // A held Enter does not go on to it.
        expect((await key('Enter', { key: 'Enter', ctrlKey: false, repeat: true }, from)).defaultPrevented, way).toBe(true);
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
        expect((await key('Enter', { key: 'Enter', ctrlKey: false, repeat: true }, from)).defaultPrevented, way).toBe(false);
        clearToasts();
        await key('Digit0');
        await wait();
      }
    });

    it('does not go there either after a click on an empty place, but does when only the window lost the focus', async () => {
      for (const hasFocus of [true, false]) {
        await open();
        const host = mount(ToastHost, { attachTo: document.body });
        await take(2);
        vi.spyOn(document, 'hasFocus').mockReturnValue(hasFocus);
        const before = card(1).element as HTMLElement;
        before.focus();
        toastButton('dismiss').focus();
        focused().blur();
        toastButton('dismiss').focus();
        toastButton('dismiss').click();
        await settle();
        expect(focused(), String(hasFocus)).toBe(hasFocus ? header() : before);
        vi.restoreAllMocks();
        clearToasts();
        host.unmount();
        await key('Digit0');
        await wait();
      }
    });

    it('does not go to a place from an earlier visit to the messages', async () => {
      await open();
      mount(ToastHost, { attachTo: document.body });
      await take(2);
      const before = card(1).element as HTMLElement;
      before.focus();
      toastButton('action').focus();
      (card(3).element as HTMLElement).focus();
      focused().blur();
      toastButton('dismiss').focus();
      toastButton('dismiss').click();
      await settle();
      expect(focused()).toBe(header());
    });

    it('goes to the button of the header when that place is gone, and not for a message about something else', async () => {
      await open();
      mount(ToastHost, { attachTo: document.body });
      await take(2);
      (card(1).element as HTMLElement).focus();
      toastButton('dismiss').focus();
      await key('KeyG', {}, document.body);
      expect(focused()).toBe(toastButton('dismiss'));
      toastButton('dismiss').click();
      await settle();
      expect(focused()).toBe(header());

      const other = document.createElement('button');
      document.body.append(other);
      other.focus();
      showToast('Other', 'info');
      await settle();
      toastButton('dismiss').focus();
      other.remove();
      toastButton('dismiss').click();
      await settle();
      expect(focused()).not.toBe(header());
    });

    it('does not move when a message goes without it', async () => {
      await open();
      mount(ToastHost, { attachTo: document.body });
      await take(2);
      const search = screen.get<HTMLInputElement>('.gb-search').element;
      toastButton('dismiss').focus();
      search.focus();
      await wait(9000);
      expect(toasts.value).toHaveLength(0);
      expect(focused()).toBe(search);
    });
  });

  describe('the messages', () => {
    it('about a graphic take the place of each other, with the undo, and leave the others', async () => {
      await open();
      await take(2);
      const other = showToast('Other', 'info', { timeoutMs: 1e6 });
      await take(3);
      expect(toasts.value.map((toast) => toast.message)).toEqual(['Στον αέρα: Στη συνέχεια', 'Other']);
      expect(toasts.value[0]).toMatchObject({ detail: 'Αντικατέστησε το «Άννα Παραδείγματος».' });
      expect(toasts.value[0]!.hint).toBe('Στον αέρα: Στη συνέχεια · Το παλιό καράβι\nΑντικατέστησε το «Άννα Παραδείγματος · παρουσίαση».');
      mock.fail();
      await take(1);
      await key('Digit0');
      expect(toasts.value.map((toast) => toast.message)).toEqual(['Κατέβηκαν όλα τα γραφικά', 'Other']);
      // The timer of a message that has gone does not take the new one away.
      await wait(8900);
      expect(toasts.value).toHaveLength(2);
      await wait(100);
      expect(toasts.value.map((toast) => toast.id)).toEqual([other]);
    });

    it('and the chips have the short name, or the full one when two would read the same', async () => {
      await open();
      const id = card(2).attributes('data-graphic-id')!;
      await take(1);
      await take(2);
      expect(screen.findAll('.gb-chip-name').map((chip) => chip.text())).toEqual(['Πρωινή παρέα', 'Άννα Παραδείγματος']);
      expect(tooltipTextOf(screen.findAll('.gb-chip')[1]!.element)).toContain('Άννα Παραδείγματος · παρουσίαση');
      await click(2);
      await updateGraphic(id, { name: 'Πρωινή παρέα · τίτλος' });
      await wait();
      await take(2);
      expect(screen.findAll('.gb-chip-name').map((chip) => chip.text())).toEqual(['Πρωινή παρέα · σήμα', 'Πρωινή παρέα · τίτλος']);
      expect(toasts.value[0]!.message).toBe('Στον αέρα: Πρωινή παρέα · τίτλος');
    });
  });

  it('a chip that goes gives the focus to the next one, then to the close button, and a held Enter stops there', async () => {
    await open();
    await take(1);
    await take(2);
    const chips = () => screen.findAll('.gb-chip').map((chip) => chip.element as HTMLElement);
    const [first, second] = chips();
    first!.focus();
    await screen.get('.gb-chip').trigger('click', { detail: 0 });
    await settle();
    expect(chips()).toEqual([second]);
    expect(document.activeElement).toBe(second);
    const held = await key('Enter', { key: 'Enter', ctrlKey: false, repeat: true }, second);
    expect(held.defaultPrevented).toBe(true);
    await wait();
    await screen.get('.gb-chip').trigger('click', { detail: 0 });
    await settle();
    expect(document.activeElement).toBe(screen.get('.gb-close').element);
    expect(useSettingsStore().graphicsBarView).toBe('pictures');

    // One that goes without the focus leaves it where it is.
    await take(1);
    (card(3).element as HTMLElement).focus();
    await key('Digit0');
    expect(document.activeElement).toBe(card(3).element);
  });

  it('brings the armed card and the picked tab into view, without motion when the system asks for less', async () => {
    let isLessMotion = false;
    vi.stubGlobal('matchMedia', () => ({ matches: isLessMotion, addEventListener() {}, removeEventListener() {} }));
    const scrolls: Array<[string, ScrollToOptions]> = [];
    vi.spyOn(Element.prototype, 'scrollBy').mockImplementation(function (this: Element, options: any) {
      scrolls.push([this.classList[0]!, options]);
    });
    // The row shows 0 to 500. Each card and tab is 200 wide.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.gb-cards, .gb-folders')) return new DOMRect(0, 0, 500, 30);
      return new DOMRect([...(this.parentElement?.children ?? [])].indexOf(this) * 200, 0, 200, 30);
    });
    try {
      await open('names');
      scrolls.length = 0;
      await key('Digit4');
      expect(state(4)).toBe('armed');
      expect(scrolls).toEqual([['gb-cards', { left: 300, behavior: 'smooth' }]]);
      isLessMotion = true;
      await key('Digit3');
      expect(scrolls.at(-1)).toEqual(['gb-cards', { left: 100, behavior: 'auto' }]);
      scrolls.length = 0;
      await key('Digit2');
      expect(scrolls).toEqual([]);
      await screen.findAll('.segment')[3]!.trigger('click');
      expect(scrolls).toEqual([['gb-folders', { left: 300, behavior: 'auto' }]]);
    } finally {
      vi.restoreAllMocks();
    }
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

    it('of breaking news brings back the title that it lowered, and of the title the breaking news', async () => {
      await open();
      for (const [first, second] of [[2, 4], [4, 3]] as const) {
        await take(first);
        await take(second);
        expect([state(first), state(second)]).toEqual(['', 'on air']);
        runToastAction(toasts.value[0]!.id);
        await settle();
        expect([state(first), state(second)]).toEqual(['on air', '']);
        await key('Digit0');
      }
    });

    it('does not touch what came to the other layer of the place since', async () => {
      await open();
      await take(2);
      await take(3);
      const late = toasts.value[0]!.action!;
      mock.stick();
      await take(4);
      // Both are up, because the older one did not come down.
      expect([state(3), state(4)]).toEqual(['on air', 'on air']);
      late.run();
      await settle();
      expect([state(2), state(3), state(4)]).toEqual(['', 'on air', 'on air']);
      expect(toasts.value[0]!.message).toBe('Η αναίρεση δεν έγινε');

      await key('Digit0');
      await take(2);
      await click(2);
      const lowered = toasts.value[0]!.action!;
      await wait();
      await take(4);
      lowered.run();
      await settle();
      expect([state(2), state(4)]).toEqual(['', 'on air']);
    });

    it('does not touch what came to the same place since', async () => {
      await open();
      await take(2);
      // The message has gone by now; this is an undo that was pressed at the last moment.
      const first = toasts.value.at(-1)!.action!;
      await take(3);
      first.run();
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
    expect(screen.findAll('.segment').map((folder) => folder.text())).toEqual(['Favourites', 'Εκπομπές', 'Τίτλοι', 'Πρόγραμμα', 'Ειδήσεις', 'No folder']);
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

// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import type { Brand, BrandData, BrandLogo } from '../../../services/brandKit';
import { useSettingsStore } from '../../../stores/settings';
import { tooltipTextOf } from '../../../lib/tooltip';
import { refusalText } from '../../../lib/refusalText';
import { clearToasts, toasts } from '../../../lib/toasts';
import SettingsModal from '../../SettingsModal.vue';
import BankPicture from '../BankPicture.vue';
import BrandKitSettings from '../BrandKitSettings.vue';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn() }));

enableAutoUnmount(afterEach);
afterEach(() => vi.unstubAllGlobals());

const logo = (n: number, more: Partial<BrandLogo> = {}): BrandLogo => ({
  sha256: String(n).repeat(64), mime: 'image/svg+xml', width: 40, height: 10, hasAlpha: true, source: `sample-${n}.svg`,
  official: true, bytesPath: '', name: `Δείγμα ${n}`, medium: 'Οθόνη', note: '', background: 'any', minPx: 0, ...more,
});
const data = (color = '#112233', more: Partial<BrandData> = {}): BrandData => ({
  colors: [{ name: 'Χρώμα', value: color }], fonts: [{ family: 'Inter', role: 'Τίτλοι' }],
  positions: { action_pct: 3.5, title_pct: 5, ticker_pct: 12 }, ...more,
});
const kit = (version: number, logos: BrandLogo[], of = data()): Brand => ({ version, data: of, logos });
const about = (version: number) => ({ version, createdAt: 0, createdBy: 'operator', note: `n${version}` });

/** What each command answers. A function is called with the arguments. */
let answers: Record<string, unknown>;
const later = <T>() => Promise.withResolvers<T>();
const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command).map(([, args]) => args as any);

beforeEach(() => {
  // Without it a picture is read at once.
  vi.stubGlobal('IntersectionObserver', undefined);
  setActivePinia(createPinia());
  clearToasts();
  answers = {
    brand_get: kit(1, [logo(1), logo(2)]),
    brand_versions: [about(1)],
    bank_asset_data: { mime: 'image/svg+xml', base64: 'PHN2Zy8+' },
  };
  vi.mocked(open).mockReset().mockResolvedValue('E:/kit');
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
    const answer = answers[command];
    return structuredClone(await (typeof answer === 'function' ? answer(args) : answer));
  });
});

const show = async () => {
  const screen = mount(BrandKitSettings, {
    props: { unsaved: reactive<{ parts: Partial<BrandData> | null }>({ parts: null }) },
    attachTo: document.body,
    global: { stubs: { teleport: true } },
  });
  await flushPromises();
  const names = () => screen.findAll('[data-testid="brand-logo"]').map((card) => card.get('.bk-name-text').text());
  const click = async (selector: string) => {
    await screen.get(selector).trigger('click');
    await flushPromises();
  };
  const confirm = () => click('.modal-footer .btn--danger');
  const remove = async (n: number) => {
    await click(`[aria-label="Αφαίρεση: Δείγμα ${n}"]`);
    await confirm();
  };
  const colorName = () => screen.get<HTMLInputElement>('[data-testid="brand-color"] input[type="text"]');
  const note = () => screen.find('[data-testid="brand-note"]');
  return { screen, names, click, confirm, remove, colorName, note, save: () => click('[data-testid="brand-save"]') };
};

describe('the Brand Kit', () => {
  it('shows a logo as it is, on the ground it is made for, and only as an image', async () => {
    answers.brand_get = kit(1, [logo(1, { minPx: 120, note: 'Για αρχή' }), logo(2, { background: 'dark' })]);
    const { screen } = await show();
    const [first, second] = screen.findAll('[data-testid="brand-logo"]');
    expect(first!.text()).toContain('Δείγμα 1ΟθόνηΓια αρχήΠλάτος τουλάχιστον 120 px');
    expect(first!.get('[role="img"]').attributes('aria-label')).toBe('Επίσημο: δεν αλλάζει');
    expect(first!.get('img').attributes('src')).toBe('data:image/svg+xml;base64,PHN2Zy8+');
    expect(screen.findAll('.bk-ground').map((ground) => ground.classes('is-dark'))).toEqual([false, true]);
    expect(second!.text()).not.toContain('Πλάτος');
  });

  it('shows the name in the place of a picture that cannot be read', async () => {
    answers.bank_asset_data = () => Promise.reject({ code: 'bank_unavailable', detail: 'damaged' });
    const { screen } = await show();
    expect(screen.find('.bk-ground img').exists() || screen.find('.bk-ground svg').exists()).toBe(false);
    expect(screen.get('.bk-ground').text()).toBe('Δείγμα 1Η εικόνα δεν διαβάζεται.');
  });

  it('says that it is loading, that it is empty, and that the bank is not there', async () => {
    const answer = later<Brand>();
    answers.brand_get = answer.promise;
    const { screen, click } = await show();
    expect(screen.text()).toContain('Διαβάζεται το Brand Kit…');
    answer.reject({ code: 'bank_unavailable', detail: 'locked' });
    await flushPromises();
    expect(screen.get('[data-testid="brand-refused"]').text()).toContain('Η τράπεζα γραφικών δεν διαβάζεται. Ό,τι είναι στον αέρα μένει.');
    expect(screen.text()).not.toContain('locked');
    expect(tooltipTextOf(screen.get('[data-testid="brand-refused"]').element as HTMLElement)).toBe('locked');

    answers.brand_get = kit(0, []);
    await click('[data-testid="brand-refused"] button');
    expect(screen.text()).toContain('Δεν υπάρχουν ακόμη λογότυπα.Κάνε εισαγωγή ενός φακέλου.');
  });

  it('saves the colours, fonts and positions as one, and only after a change', async () => {
    const { screen, colorName, save, note } = await show();
    const button = screen.get<HTMLButtonElement>('[data-testid="brand-save"]');
    expect(button.element.disabled).toBe(true);
    await colorName().setValue('Άλλο');
    await screen.get('[data-testid="brand-font"] select').setValue('Montserrat');
    await screen.get('[data-testid="brand-title_pct"]').setValue('10');
    expect(button.element.disabled).toBe(false);
    expect(screen.get('.is-title_pct').attributes('style')).toContain('10%');

    const wanted = data('#112233', {
      colors: [{ name: 'Άλλο', value: '#112233' }], fonts: [{ family: 'Montserrat', role: 'Τίτλοι' }],
      positions: { action_pct: 3.5, title_pct: 10, ticker_pct: 12 },
    });
    answers.brand_set = ({ data }: { data: BrandData }) => kit(2, [logo(1)], data);
    await save();
    expect(calls('brand_set')).toEqual([{ data: wanted, note: undefined }]);
    expect([button.element.disabled, note().text()]).toEqual([true, 'Το Brand Kit αποθηκεύτηκε.']);
  });

  it('makes one version of two quick saves, and keeps what was typed meanwhile', async () => {
    const answer = later<Brand>();
    answers.brand_set = answer.promise;
    const { screen, colorName, save } = await show();
    await colorName().setValue('Ένα');
    void screen.get('[data-testid="brand-save"]').trigger('click');
    void screen.get('[data-testid="brand-save"]').trigger('click');
    await save();
    expect(calls('brand_set')).toHaveLength(1);
    await colorName().setValue('Δύο');
    answer.resolve(kit(2, [logo(1)], data('#112233', { colors: [{ name: 'Ένα', value: '#112233' }] })));
    await flushPromises();
    expect(colorName().element.value).toBe('Δύο');
    expect(screen.props('unsaved').parts).toEqual({ colors: [{ name: 'Δύο', value: '#112233' }] });
  });

  it('keeps the edits when a save is refused, and says why in the language of the app', async () => {
    answers.brand_set = () => Promise.reject({ code: 'brand_data', detail: 'The name of a colour is empty.' });
    const { screen, colorName, save, note } = await show();
    await colorName().setValue('');
    await save();
    expect(note().text()).toContain('Κάθε χρώμα θέλει όνομα');
    expect(screen.text()).not.toContain('empty');
    expect(tooltipTextOf(note().get('[tabindex="0"]').element as HTMLElement)).toBe('The name of a colour is empty.');
    expect(screen.props('unsaved').parts).toEqual({ colors: [{ name: '', value: '#112233' }] });
    expect(screen.get<HTMLButtonElement>('[data-testid="brand-save"]').element.disabled).toBe(false);
  });

  it('asks before it removes a logo, and keeps the edits', async () => {
    answers.brand_logo_remove = kit(1, [logo(2)]);
    const { screen, names, click, confirm, colorName } = await show();
    await colorName().setValue('Άλλο');
    await click('[aria-label="Αφαίρεση: Δείγμα 1"]');
    expect(calls('brand_logo_remove')).toEqual([]);
    expect(screen.get('[role="dialog"]').text()).toContain('Η εικόνα μένει στην τράπεζα γραφικών, και μια εισαγωγή το φέρνει πίσω.');
    await confirm();
    expect(calls('brand_logo_remove')).toEqual([{ sha256: '1'.repeat(64) }]);
    expect(names()).toEqual(['Δείγμα 2']);
    expect(colorName().element.value).toBe('Άλλο');
  });

  it('imports a folder, tells the warnings, and changes only the parts without edits', async () => {
    const came = kit(2, [logo(1), logo(3)], data('#445566', { fonts: [{ family: 'Roboto', role: 'Νέα' }] }));
    answers.brand_import = { brand: came, imported: [{ ...logo(1), warnings: [] }, { ...logo(3), warnings: ['no_alpha', 'no_view_box'] }] };
    const { screen, names, click, colorName, note } = await show();
    await colorName().setValue('Άλλο');
    await click('[data-testid="brand-import"]');
    expect(calls('brand_import')).toEqual([{ folder: 'E:/kit' }]);
    expect(names()).toEqual(['Δείγμα 1', 'Δείγμα 3']);
    expect(note().text()).toContain('Ήρθαν 2 λογότυπα. Οι αλλαγές που δεν αποθήκευσες έμειναν.');
    expect(note().findAll('li').map((line) => line.text().split(' ').slice(0, 3).join(' '))).toEqual(['sample-3.svg: δεν έχει', 'sample-3.svg: δεν έχει']);
    expect(colorName().element.value).toBe('Άλλο');
    expect(screen.get<HTMLSelectElement>('[data-testid="brand-font"] select').element.value).toBe('Roboto');
    // A damaged picture may be whole again.
    expect(calls('bank_asset_data')).toHaveLength(4);

    await click('[data-testid="brand-discard"]');
    expect([colorName().element.value, screen.props('unsaved').parts]).toEqual(['Χρώμα', null]);
  });

  it('does nothing when no folder is chosen, and exports to the one that is', async () => {
    answers.brand_export = 2;
    const { click, note } = await show();
    vi.mocked(open).mockResolvedValueOnce(null);
    await click('[data-testid="brand-import"]');
    expect([calls('brand_import'), note().exists()]).toEqual([[], false]);
    await click('[data-testid="brand-export"]');
    expect([calls('brand_export'), note().text()]).toEqual([[{ folder: 'E:/kit' }], 'Γράφτηκαν 2 λογότυπα στον φάκελο.']);
  });

  it('restores a version after a question that names the edits it drops', async () => {
    answers.brand_versions = [about(2), about(1)];
    answers.brand_get = kit(2, [logo(1)]);
    answers.brand_restore = kit(3, [logo(1)], data('#445566'));
    const { screen, click, confirm, colorName } = await show();
    await colorName().setValue('Άλλο');
    await click('[data-testid="brand-version"] button');
    expect(screen.get('[role="dialog"]').text()).toContain('Οι αλλαγές που δεν αποθήκευσες θα χαθούν.');
    await confirm();
    expect(calls('brand_restore')).toEqual([{ version: 1 }]);
    expect([colorName().element.value, screen.props('unsaved').parts]).toEqual(['Χρώμα', null]);
  });

  it('starts nothing else while an import runs', async () => {
    const answer = later<unknown>();
    answers.brand_import = answer.promise;
    const { names, click, remove } = await show();
    await click('[data-testid="brand-import"]');
    await click('[data-testid="brand-import"]');
    await expect(remove(1)).rejects.toThrow();
    expect([calls('brand_import').length, calls('brand_logo_remove')]).toEqual([1, []]);
    answer.resolve({ brand: kit(2, [logo(1), logo(2), logo(3)]), imported: [] });
    await flushPromises();
    answers.brand_logo_remove = kit(2, [logo(2), logo(3)]);
    await remove(1);
    expect(names()).toEqual(['Δείγμα 2', 'Δείγμα 3']);
  });

  it('keeps the newer list of versions when an older one comes after it', async () => {
    const [older, newer] = [later<unknown>(), later<unknown>()];
    const { screen, colorName, save } = await show();
    const lists = [older, newer];
    answers.brand_versions = () => lists.shift()!.promise;
    let version = 1;
    answers.brand_set = ({ data }: { data: BrandData }) => kit(++version, [logo(1)], data);
    for (const name of ['Δύο', 'Τρία']) {
      await colorName().setValue(name);
      await save();
    }
    newer.resolve([about(3), about(2), about(1)]);
    await flushPromises();
    older.resolve([about(2), about(1)]);
    await flushPromises();
    expect(screen.findAll('[data-testid="brand-version"]')).toHaveLength(3);
  });

  it('opened again during an import, shows what the import brought and not what was before', async () => {
    const answer = later<unknown>();
    answers.brand_import = answer.promise;
    const first = await show();
    await first.click('[data-testid="brand-import"]');
    first.screen.unmount();
    const second = await show();
    expect(second.names()).toEqual([]);
    answers.brand_get = kit(2, [logo(3)]);
    answer.resolve({ brand: kit(2, [logo(3)]), imported: [] });
    await flushPromises();
    expect(second.names()).toEqual(['Δείγμα 3']);
  });

  it('closed during an import that is refused, the operator still learns that the logos did not come in', async () => {
    const answer = later<unknown>();
    answers.brand_import = answer.promise;
    const { screen, click } = await show();
    await click('[data-testid="brand-import"]');
    screen.unmount();
    const why = { code: 'image_broken', detail: 'sample-1.svg' };
    answer.reject(why);
    await flushPromises();
    expect(toasts.value.map(({ message, tone, detail, hint }) => ({ message, tone, detail, hint }))).toEqual([{ message: `Brand Kit: ${refusalText(why).text}`, tone: 'error', detail: undefined, hint: 'sample-1.svg' }]);
  });

  it.each(['brand_get', 'brand_set', 'bank_asset_data'])('closed while %s runs, it is silent, but for a save that is refused', async (command) => {
    const problems = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    for (const fails of [false, true]) {
      const answer = later<unknown>();
      const before = answers[command];
      answers[command] = answer.promise;
      const { screen, colorName, save } = await show();
      if (command === 'brand_set') {
        await colorName().setValue(`Άλλο ${fails}`);
        await save();
      }
      expect(calls(command).length).toBeGreaterThan(0);
      screen.unmount();
      const [seen, images] = [vi.mocked(invoke).mock.calls.length, document.querySelectorAll('img').length];
      if (fails) answer.reject({ code: 'bank_unavailable', detail: 'x' });
      else answer.resolve(command === 'bank_asset_data' ? { mime: 'image/png', base64: '' } : kit(2, [logo(1)]));
      await flushPromises();
      expect([vi.mocked(invoke).mock.calls.length, document.querySelectorAll('img').length, toasts.value.length]).toEqual([seen, images, fails && command === 'brand_set' ? 1 : 0]);
      answers[command] = before;
    }
    problems.forEach((problem) => expect(problem).not.toHaveBeenCalled());
  });

  it('starts no import when it was closed while the folder was being chosen', async () => {
    const chosen = later<string>();
    vi.mocked(open).mockReturnValueOnce(chosen.promise as never);
    const { screen, click } = await show();
    await click('[data-testid="brand-import"]');
    screen.unmount();
    chosen.resolve('E:/kit');
    await flushPromises();
    expect(calls('brand_import')).toEqual([]);
  });

  it('has a sentence for a code that it does not know, in both languages', () => {
    expect(refusalText({ code: 'from_a_newer_aether', detail: 'why' })).toEqual({ text: 'Δεν έγινε. Ξαναδοκίμασε.', detail: 'why' });
    expect(refusalText({ code: 'constructor', detail: '' }).text).toBe('Δεν έγινε. Ξαναδοκίμασε.');
    useSettingsStore().locale = 'en';
    expect(refusalText('plain text')).toEqual({ text: 'It was not done. Try again.', detail: 'plain text' });
    expect(refusalText({ code: 'kit_empty', detail: '' }).text).toBe('The folder has neither a kit.json nor pictures.');
  });
});

describe('the Brand Kit inside the Settings', () => {
  const button = (text: string) => [...document.body.querySelectorAll('button')].find((one) => one.textContent?.trim() === text)!;
  const colorName = () => document.body.querySelector<HTMLInputElement>('[data-testid="brand-color"] input[type="text"]')!;
  const openSettings = async () => {
    const settings = mount(SettingsModal, { props: { isOpen: true, initialSection: 'graphics' }, attachTo: document.body });
    await vi.waitFor(() => expect(colorName()).toBeTruthy());
    colorName().value = 'Άλλο';
    colorName().dispatchEvent(new Event('input'));
    await flushPromises();
    return settings;
  };

  it('is asked for only when its section opens', async () => {
    mount(SettingsModal, { props: { isOpen: true, initialSection: 'appearance' }, attachTo: document.body });
    await flushPromises();
    expect(calls('brand_get')).toEqual([]);
  });

  it('keeps the edits while another section is open', async () => {
    await openSettings();
    button('Hardware').click();
    await flushPromises();
    expect(colorName()).toBeNull();
    button('Graphics (CG)').click();
    await vi.waitFor(() => expect(colorName()?.value).toBe('Άλλο'));
  });

  it('stays open after the Save of the Settings while the kit has edits', async () => {
    const settings = await openSettings();
    (settings.vm as any).localState.debugMode = !(settings.vm as any).localState.debugMode;
    await flushPromises();
    button('Save').click();
    await flushPromises();
    expect(settings.emitted('close')).toBeUndefined();
    expect(colorName().value).toBe('Άλλο');
    expect(toasts.value.map((toast) => toast.message)).toEqual([expect.stringContaining('Το Brand Kit έχει αλλαγές')]);
    button('Cancel').click();
    await flushPromises();
    expect(settings.emitted('close')).toHaveLength(1);
  });

  const click = async (target: HTMLElement) => {
    target.focus();
    target.click();
    await flushPromises();
  };
  const at = (id: string) => document.body.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const back = async () => {
    await click(button('Graphics (CG)'));
    await vi.waitFor(() => expect(colorName()).toBeTruthy());
  };
  const saveSettings = async (settings: Awaited<ReturnType<typeof openSettings>>) => {
    (settings.vm as any).localState.debugMode = !(settings.vm as any).localState.debugMode;
    await flushPromises();
    await click(button('Save'));
    return settings.emitted('close')?.length ?? 0;
  };
  const named = (name: string, value = '#112233') => data(value, { colors: [{ name, value }] });
  /** Presses Save in the kit, with an edit, and goes to another section before the answer. */
  const leaveDuringSave = async () => {
    const answer = later<Brand>();
    answers.brand_set = answer.promise;
    const settings = await openSettings();
    await click(at('brand-save'));
    return { settings, answer };
  };
  const confirmRestore = async () => {
    await click(document.body.querySelector<HTMLElement>('[data-testid="brand-version"] button')!);
    await click(document.body.querySelector<HTMLElement>('.modal-footer .btn--danger')!);
  };

  describe('left while a call runs', () => {
    it.each(['before', 'after'])('has nothing unsaved when the save succeeds %s the return', async (when) => {
      const { settings, answer } = await leaveDuringSave();
      await click(button('Hardware'));
      if (when === 'after') await click(button('Graphics (CG)'));
      answers.brand_get = kit(2, [], named('Άλλο'));
      answer.resolve(kit(2, [], named('Άλλο')));
      await flushPromises();
      await back();
      expect([colorName().value, at('brand-save').disabled]).toEqual(['Άλλο', true]);
      expect(await saveSettings(settings)).toBe(1);
    });

    it('lets the Save of the Settings close when the save succeeds and nobody returns', async () => {
      const { settings, answer } = await leaveDuringSave();
      await click(button('Hardware'));
      answer.resolve(kit(2, [], named('Άλλο')));
      await flushPromises();
      expect(await saveSettings(settings)).toBe(1);
      expect(toasts.value.map((toast) => toast.message)).toEqual(['Settings saved']);
    });

    it('keeps what was typed after the save began', async () => {
      const { settings, answer } = await leaveDuringSave();
      colorName().value = 'Χρώμα';
      colorName().dispatchEvent(new Event('input'));
      await click(button('Hardware'));
      answers.brand_get = kit(2, [], named('Άλλο'));
      answer.resolve(kit(2, [], named('Άλλο')));
      await flushPromises();
      expect(await saveSettings(settings)).toBe(0);
      await back();
      expect([colorName().value, at('brand-save').disabled]).toEqual(['Χρώμα', false]);
    });

    it('does not bring the dropped edits back over a restored version', async () => {
      const answer = later<Brand>();
      answers.brand_versions = [about(2), about(1)];
      answers.brand_get = kit(2, []);
      answers.brand_restore = answer.promise;
      const settings = await openSettings();
      await confirmRestore();
      expect(calls('brand_restore')).toHaveLength(1);
      await click(button('Hardware'));
      answers.brand_get = kit(3, [], named('Παλιό', '#445566'));
      answer.resolve(kit(3, [], named('Παλιό', '#445566')));
      await flushPromises();
      await back();
      expect([colorName().value, at('brand-discard')]).toEqual(['Παλιό', null]);
      expect(await saveSettings(settings)).toBe(1);
    });

    it('keeps the edits when the save fails', async () => {
      const { settings, answer } = await leaveDuringSave();
      await click(button('Hardware'));
      answer.reject({ code: 'bank_unavailable', detail: 'x' });
      await flushPromises();
      expect(await saveSettings(settings)).toBe(0);
      await back();
      expect([colorName().value, at('brand-save').disabled]).toEqual(['Άλλο', false]);
    });

    it.each([false, true])('brings nothing back into Settings that were closed and opened again (fails: %s)', async (fails) => {
      const { settings, answer } = await leaveDuringSave();
      colorName().value = 'Τρίτο';
      colorName().dispatchEvent(new Event('input'));
      await flushPromises();
      await click(button('Cancel'));
      await settings.setProps({ isOpen: false });
      await settings.setProps({ isOpen: true });
      const now = named(fails ? 'Χρώμα' : 'Άλλο');
      answers.brand_get = kit(2, [], now);
      if (fails) answer.reject({ code: 'bank_unavailable', detail: 'x' });
      else answer.resolve(kit(2, [], now));
      await flushPromises();
      await vi.waitFor(() => expect(colorName()).toBeTruthy());
      expect([colorName().value, at('brand-discard')]).toEqual([now.colors[0]!.name, null]);
    });

    it('reports that nothing is unsaved when the kit already has the edits', async () => {
      const settings = await openSettings();
      await click(button('Hardware'));
      answers.brand_get = kit(2, [], named('Άλλο'));
      await back();
      expect(await saveSettings(settings)).toBe(1);
    });
  });

  describe('the focus', () => {
    /** Where the keys go. A disabled button has lost them, and the body gives them to the rundown. */
    const focused = () => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.closest('[role="dialog"]') ?? null).not.toBeNull();
      expect(active!.matches(':disabled')).toBe(false);
      return active!;
    };
    const rows = (id: string) => [...document.body.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
    const removeOf = (row: HTMLElement) => row.querySelector<HTMLElement>('.btn--icon')!;

    it.each([
      ['brand-color', 'Νέο χρώμα'],
      ['brand-font', 'Νέα γραμματοσειρά'],
    ])('goes from a removed %s to the next one, and then to its add button', async (id, add) => {
      answers.brand_get = kit(1, [], data('#112233', {
        colors: [{ name: 'Α', value: '#111111' }, { name: 'Β', value: '#222222' }],
        fonts: [{ family: 'Inter', role: 'Α' }, { family: 'Roboto', role: 'Β' }],
      }));
      await openSettings();
      await click(removeOf(rows(id)[0]!));
      expect(rows(id)).toHaveLength(1);
      expect(focused()).toBe(removeOf(rows(id)[0]!));
      const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true });
      focused().dispatchEvent(held);
      expect(held.defaultPrevented).toBe(true);
      await click(removeOf(rows(id)[0]!));
      expect(focused()).toBe(button(add));
    });

    it('stays in Settings when their Save leaves them open', async () => {
      expect(await saveSettings(await openSettings())).toBe(0);
      expect(focused()).toBe(button('Graphics (CG)'));
    });

    it('stays there also with a search in the list of sections', async () => {
      const settings = await openSettings();
      const search = document.body.querySelector<HTMLInputElement>('input[placeholder^="Find a setting"]')!;
      search.value = 'debug';
      search.dispatchEvent(new Event('input'));
      await flushPromises();
      expect(await saveSettings(settings)).toBe(0);
      expect(focused()).toBe(button('Graphics (CG)'));
    });

    it('goes to Import after the edits are undone', async () => {
      await openSettings();
      await click(at('brand-discard'));
      expect(focused()).toBe(at('brand-import'));
    });

    it.each([false, true])('stays while the kit is saved, and after it (fails: %s)', async (fails) => {
      const { answer } = await leaveDuringSave();
      focused();
      if (fails) answer.reject({ code: 'bank_unavailable', detail: 'x' });
      else answer.resolve(kit(2, [], named('Άλλο')));
      await flushPromises();
      expect(focused()).toBe(at(fails ? 'brand-save' : 'brand-import'));
      await click(at('brand-note').querySelector<HTMLElement>('.btn--icon')!);
      expect(at('brand-note')).toBeNull();
      focused();
    });

    it.each(['import', 'export'])('returns to %s after its dialog and its work', async (what) => {
      const [chosen, answer] = [later<string | null>(), later<unknown>()];
      vi.mocked(open).mockReturnValueOnce(chosen.promise as never);
      answers[`brand_${what}`] = answer.promise;
      await openSettings();
      await click(at(`brand-${what}`));
      focused();
      chosen.resolve('E:/kit');
      await flushPromises();
      focused();
      answer.resolve(what === 'export' ? 2 : { brand: kit(2, [logo(1)]), imported: [] });
      await flushPromises();
      expect(focused()).toBe(at(`brand-${what}`));

      vi.mocked(open).mockResolvedValueOnce(null);
      await click(at(`brand-${what}`));
      expect(focused()).toBe(at(`brand-${what}`));
    });

    it('goes from a removed logo to the next, to the one before, and to Import', async () => {
      answers.brand_get = kit(1, [logo(1), logo(2), logo(3)]);
      await openSettings();
      const remove = async (n: number, left: number[]) => {
        const answer = later<Brand>();
        answers.brand_logo_remove = answer.promise;
        await click(document.body.querySelector<HTMLElement>(`[aria-label="Αφαίρεση: Δείγμα ${n}"]`)!);
        await click(document.body.querySelector<HTMLElement>('.modal-footer .btn--danger')!);
        focused();
        answer.resolve(kit(1, left.map((one) => logo(one))));
        await flushPromises();
        return focused().getAttribute('aria-label') ?? focused().dataset.testid;
      };
      expect(await remove(2, [1, 3])).toBe('Αφαίρεση: Δείγμα 3');
      expect(await remove(3, [1])).toBe('Αφαίρεση: Δείγμα 1');
      expect(await remove(1, [])).toBe('brand-import');
    });

    it('returns to the version that was restored', async () => {
      const answer = later<Brand>();
      answers.brand_versions = [about(2), about(1)];
      answers.brand_get = kit(2, []);
      answers.brand_restore = answer.promise;
      await openSettings();
      await confirmRestore();
      focused();
      answers.brand_versions = [about(3), about(2), about(1)];
      answer.resolve(kit(3, []));
      await flushPromises();
      expect(focused().closest('[data-testid="brand-version"]')?.textContent).toContain('Έκδοση 1');
    });

    it('stays where the operator took it while a call ran', async () => {
      const { answer } = await leaveDuringSave();
      colorName().focus();
      answer.resolve(kit(2, [], named('Άλλο')));
      await flushPromises();
      expect(focused()).toBe(colorName());
    });

    it('stays when the kit is read again', async () => {
      answers.brand_get = () => Promise.reject({ code: 'bank_unavailable', detail: 'x' });
      mount(SettingsModal, { props: { isOpen: true, initialSection: 'graphics' }, attachTo: document.body });
      await vi.waitFor(() => expect(at('brand-refused')).toBeTruthy());
      const answer = later<Brand>();
      answers.brand_get = answer.promise;
      await click(at('brand-refused').querySelector('button')!);
      focused();
      answer.resolve(kit(1, []));
      await flushPromises();
      focused();
    });

    it.each([
      ['brand-color', 'Νέο χρώμα', 64, 'Έως 64 χρώματα.', 'Up to 64 colours.'],
      ['brand-font', 'Νέα γραμματοσειρά', 20, 'Έως 20 γραμματοσειρές.', 'Up to 20 fonts.'],
    ])('adds a %s up to the limit of the bank, and says the limit', async (id, add, max, el, en) => {
      answers.brand_get = kit(1, [], data('#112233', {
        colors: Array.from({ length: 63 }, () => ({ name: 'Α', value: '#111111' })),
        fonts: Array.from({ length: 19 }, () => ({ family: 'Inter' as const, role: 'Α' })),
      }));
      await openSettings();
      const more = button(add) as HTMLButtonElement;
      expect([more.disabled, more.title]).toEqual([false, '']);
      await click(more);
      expect(rows(id)).toHaveLength(max);
      expect([more.disabled, more.title]).toEqual([true, el]);
      expect(focused()).toBe(rows(id).at(-1)!.querySelector('input[type="text"]'));
      useSettingsStore().locale = 'en';
      await flushPromises();
      expect(more.title).toBe(en);
      await click(removeOf(rows(id).at(-1)!));
      expect([more.disabled, more.title]).toEqual([false, '']);
      expect(focused()).toBe(more);
    });
  });
});

describe('the pictures of the Brand Kit', () => {
  /** Tells every observer that is left what is near the view. */
  let watched: { near: () => void; root: Element | null }[];
  beforeEach(() => {
    watched = [];
    vi.stubGlobal('IntersectionObserver', class {
      private mine: (typeof watched)[number];
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.mine = { near: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never), root: options?.root as Element };
      }
      observe() {
        watched.push(this.mine);
      }
      disconnect() {
        watched = watched.filter((one) => one !== this.mine);
      }
    });
  });
  const reads = () => calls('bank_asset_data').length;
  const picture = (n: number) => mount(BankPicture, { props: { sha256: String(n), name: `Δείγμα ${n}` }, attachTo: document.body });
  const nearAll = async () => {
    [...watched].forEach((one) => one.near());
    await flushPromises();
  };

  it('are read when they come near the view, and are watched no longer', async () => {
    const [first] = [picture(1), picture(2)];
    await flushPromises();
    expect([reads(), watched.length]).toEqual([0, 2]);
    watched[0]!.near();
    await flushPromises();
    expect([reads(), watched.length, first!.find('img').exists()]).toEqual([1, 1, true]);
  });

  it('are read a little before they are seen: the margin counts from what scrolls', async () => {
    mount(SettingsModal, { props: { isOpen: true, initialSection: 'graphics' }, attachTo: document.body });
    await vi.waitFor(() => expect(watched).toHaveLength(2));
    expect(watched[0]!.root.classList.contains('settings-pane')).toBe(true);
  });

  it('are read four at a time, also after one that fails', async () => {
    const answered = Array.from({ length: 6 }, () => later<unknown>());
    let next = 0;
    answers.bank_asset_data = () => answered[next++]!.promise;
    for (let n = 0; n < 6; n++) picture(n);
    await nearAll();
    expect(reads()).toBe(4);
    answered[0]!.reject({ code: 'bank_unavailable', detail: 'x' });
    await flushPromises();
    expect(reads()).toBe(5);
    answered[1]!.resolve({ mime: 'image/png', base64: '' });
    await flushPromises();
    expect(reads()).toBe(6);
  });

  it('give back their observer and their place when they go away', async () => {
    answers.bank_asset_data = () => new Promise(() => {});
    const unseen = picture(9);
    unseen.unmount();
    expect(watched).toEqual([]);
    const shown = [0, 1, 2, 3, 4, 5].map(picture);
    await nearAll();
    expect(reads()).toBe(4);
    shown[4]!.unmount();
    shown[0]!.unmount();
    await flushPromises();
    expect(calls('bank_asset_data').map((args) => args.sha256)).toEqual(['0', '1', '2', '3', '5']);
    shown.forEach((one) => one.unmount());
    [6, 7, 8, 9].forEach(picture);
    await nearAll();
    expect(reads()).toBe(9);
  });
});

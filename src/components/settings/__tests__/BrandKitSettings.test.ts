// @vitest-environment happy-dom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import type { Brand, BrandData, BrandLogo } from '../../../services/brandKit';
import { useSettingsStore } from '../../../stores/settings';
import { tooltipTextOf } from '../../../lib/tooltip';
import { refusalText } from '../../../lib/refusalText';
import { clearToasts, toasts } from '../../../lib/toasts';
import SettingsModal from '../../SettingsModal.vue';
import BrandKitSettings from '../BrandKitSettings.vue';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn() }));

enableAutoUnmount(afterEach);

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

const show = async (unsaved: Partial<BrandData> | null = null) => {
  const screen = mount(BrandKitSettings, {
    props: { unsaved, 'onUpdate:unsaved': (parts: Partial<BrandData> | null) => void screen.setProps({ unsaved: parts }) },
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
    expect(screen.props('unsaved')).toEqual({ colors: [{ name: 'Δύο', value: '#112233' }] });
  });

  it('keeps the edits when a save is refused, and says why in the language of the app', async () => {
    answers.brand_set = () => Promise.reject({ code: 'brand_data', detail: 'The name of a colour is empty.' });
    const { screen, colorName, save, note } = await show();
    await colorName().setValue('');
    await save();
    expect(note().text()).toContain('Κάθε χρώμα θέλει όνομα');
    expect(screen.text()).not.toContain('empty');
    expect(tooltipTextOf(note().get('[tabindex="0"]').element as HTMLElement)).toBe('The name of a colour is empty.');
    expect(screen.props('unsaved')).toEqual({ colors: [{ name: '', value: '#112233' }] });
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
    expect([colorName().element.value, screen.props('unsaved')]).toEqual(['Χρώμα', null]);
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
    expect([colorName().element.value, screen.props('unsaved')]).toEqual(['Χρώμα', null]);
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

  it.each(['brand_get', 'brand_set', 'bank_asset_data'])('closed while %s runs, it is silent whatever the answer', async (command) => {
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
      expect([vi.mocked(invoke).mock.calls.length, document.querySelectorAll('img').length, toasts.value]).toEqual([seen, images, []]);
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
});

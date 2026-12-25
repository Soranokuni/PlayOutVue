// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import DeckLinkWizard from '../DeckLinkWizard.vue';
import SettingsModal from '../SettingsModal.vue';
import { toasts } from '../../lib/toasts';

/**
 * Two buttons install the CG templates on the way to something else. That
 * something still happens when the templates cannot be written, and the
 * operator must hear that CasparCG keeps the old graphics.
 */

const WHY = "Failed to write template 'D:/caspar/template/playout/advisory.html': Access is denied.";

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const answers: Record<string, unknown> = {};
const button = (text: string) => Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;

describe('templates that were not installed', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toasts.value = [];
    for (const key of Object.keys(answers)) delete answers[key];
    vi.mocked(invoke).mockImplementation(async (cmd: string) => answers[cmd] ?? null);
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each([[WHY, 1], [null, 0]])('are reported when CG Studio opens: %s', async (deploy_error, count) => {
    answers.open_cg_studio_in_browser = { url: 'http://127.0.0.1:6258/studio', deploy_error };
    const wrapper = mount(SettingsModal, { props: { isOpen: true, initialSection: 'graphics' }, attachTo: document.body });
    await nextTick();
    button('Open CG Studio').click();
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith('open_cg_studio_in_browser', expect.anything());
    expect(toasts.value.map((t) => [t.tone, t.detail])).toEqual(count ? [['error', WHY]] : []);
    wrapper.unmount();
  });

  // Both ways in which Rust says it: the outcome does not depend on the words.
  const REASONS = [WHY, "Template 'D:/caspar/template/playout/advisory_studio.html' does not contain what was written to it"];
  const named = (why: string) => `playout/advisory_studio.html (${why})`;
  const partial = (why: string) => ({ template_dir: 'D:/caspar/template/playout', deployed: ['playout/advisory.html'], skipped: ['playout/crawl.html'], failed: [named(why)] });

  it.each(REASONS)('are named when only a file CasparCG does not read is missing: Settings, %s', async (why) => {
    answers.deploy_caspar_templates = partial(why);
    const wrapper = mount(SettingsModal, { props: { isOpen: true, initialSection: 'graphics' }, attachTo: document.body });
    await nextTick();
    await (wrapper.vm as any).deployTemplatesFromSettings();
    await flushPromises();
    expect(toasts.value.map((t) => [t.tone, t.detail])).toEqual([['error', named(why)]]);
    wrapper.unmount();
  });

  it.each(REASONS)('are named when only a file CasparCG does not read is missing: DeckLink wizard, %s', async (why) => {
    answers.deploy_caspar_templates = partial(why);
    const wrapper = mount(DeckLinkWizard, { props: { isOpen: true }, attachTo: document.body });
    const vm = wrapper.vm as any;
    await vm.deployTemplates();
    expect(vm.statusMessage).toContain('1 installed, 1 existing');
    expect(vm.errorMessage).toContain(named(why));
    wrapper.unmount();
  });

  it.each([
    [WHY, null, WHY],
    [null, partial(REASONS[1]!), named(REASONS[1]!)],
    [null, { ...partial(''), failed: [] }, ''],
    [null, null, ''],
  ])('are reported by the DeckLink wizard, which stays open to say it: %s, %o', async (template_error, templates_deployed, said) => {
    const stays = said !== '';
    vi.useFakeTimers();
    try {
      answers.apply_caspar_decklink_config = { backup_path: 'D:/caspar/casparcg.config.bak', template_error, templates_deployed };
      const wrapper = mount(DeckLinkWizard, { props: { isOpen: true }, attachTo: document.body });
      const vm = wrapper.vm as any;
      await nextTick();
      vm.errorMessage = '';
      vm.activeStep = 6;
      await nextTick();
      button('Apply and save').click();
      await vi.advanceTimersByTimeAsync(3000);

      expect(document.body.querySelector('.status.error')?.textContent ?? '').toContain(said);
      expect(!!document.body.querySelector('.status.error')).toBe(stays);
      expect(!wrapper.emitted('close')).toBe(stays);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

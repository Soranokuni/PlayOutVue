// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Trigger on-air advisory" sent its own `CG ADD` straight to the engine. That
 * loads the template a second time over the one on air (the station logo
 * blinks), and the service never learns what is showing.
 */
const { invoke, applyComplianceForItem } = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]) => null),
  applyComplianceForItem: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));
vi.mock('../../services/playout', async () => {
  const { ref } = await import('vue');
  return {
    activePlayoutCapabilities: ref({ compliance: true }),
    getActivePlayoutService: () => ({ applyComplianceForItem, clearCompliance: vi.fn(async () => {}) }),
  };
});

import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useRundownStore } from '../../stores/rundown';
import ComplianceModule from '../ComplianceModule.vue';

describe('the Inspector shows a badge through the playout service', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    invoke.mockClear();
    applyComplianceForItem.mockClear();
  });

  it('never talks to the engine itself', async () => {
    const store = useRundownStore();
    store.addItem({
      type: 'video', filename: 'film.mp4', path: 'D:/media/film.mp4',
      duration: 60, complianceRating: '16', complianceDescriptors: ['violence'], complianceText: 'ΣΚΗΝΕΣ ΒΙΑΣ',
    } as any);
    const row = store.activeItems[0]!;
    store.selectedItemId = row.id;
    const wrapper = mount(ComplianceModule);

    await wrapper.get('.btn-trigger-advisory').trigger('click');
    await vi.waitFor(() => expect(applyComplianceForItem).toHaveBeenCalledTimes(1));

    expect(applyComplianceForItem.mock.calls[0]![0]).toMatchObject({
      id: row.id, complianceRating: '16', complianceDescriptors: ['violence'], complianceText: 'ΣΚΗΝΕΣ ΒΙΑΣ',
    });
    expect(invoke.mock.calls.filter(([cmd]) => String(cmd).startsWith('caspar_'))).toEqual([]);
  });
});

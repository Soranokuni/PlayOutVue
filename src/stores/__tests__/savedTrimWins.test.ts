import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn() }));

import { useMediaLibraryStore, type LibraryAsset } from '../mediaLibrary';
import { useRundownStore } from '../rundown';

/**
 * TRIM-CONTRACT-AUDIT C-10. A list the library asked for before a trim was
 * saved can arrive after it. It carries the old trim, and used to put it back:
 * the clip then went on air with the cut the operator had just replaced.
 */
const uuid = '11111111-1111-4111-8111-111111111111';
const asset = (inMs: number, outMs: number): LibraryAsset => ({
  uuid, current_path: 'D:/media/a.mp4', display_name: 'a', virtual_folder: '/',
  duration_ms: 10_000, trim_in_ms: inMs, trim_out_ms: outMs, rating: '', tp: 'None', status: 'ready'
});

describe('a saved trim against an older library list', () => {
  let library: ReturnType<typeof useMediaLibraryStore>;
  let rundown: ReturnType<typeof useRundownStore>;
  const row = () => {
    const item = rundown.activeItems[0]!;
    return [item.trim_in_ms, item.trim_out_ms];
  };
  const inLibrary = () => [library.assets[0]!.trim_in_ms, library.assets[0]!.trim_out_ms];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    setActivePinia(createPinia());
    library = useMediaLibraryStore();
    rundown = useRundownStore();
    library.setAssets([asset(0, 10_000)], { requestedAt: 900 });
    rundown.addItem({
      filename: 'a', path: 'D:/media/a.mp4', type: 'video', playoutvueId: uuid,
      duration: 10, duration_ms: 10_000, inPoint: 0, outPoint: 10_000, trim_in_ms: 0, trim_out_ms: 10_000
    } as never);
  });
  afterEach(() => vi.useRealTimers());

  it('keeps the saved trim when a list that left earlier arrives', () => {
    vi.setSystemTime(2_000);
    rundown.updateAssetTrim({ uuid }, 2_000, 7_000);
    expect(row()).toEqual([2_000, 7_000]);
    expect(inLibrary()).toEqual([2_000, 7_000]);

    library.setAssets([asset(0, 10_000)], { requestedAt: 1_990 });
    expect(row()).toEqual([2_000, 7_000]);
    expect(inLibrary()).toEqual([2_000, 7_000]);
  });

  it('takes the service at its word again from the next list on', () => {
    vi.setSystemTime(2_000);
    rundown.updateAssetTrim({ uuid }, 2_000, 7_000);
    library.setAssets([asset(1_000, 9_000)], { requestedAt: 2_500 });
    expect(row()).toEqual([1_000, 9_000]);
    library.setAssets([asset(0, 10_000)], { requestedAt: 1_990 });
    expect(row()).toEqual([0, 10_000]);
  });

  it('does not bring the old trim back when the last list is replayed', () => {
    vi.setSystemTime(2_000);
    rundown.updateAssetTrim({ uuid }, 2_000, 7_000);
    const id = rundown.activeItems[0]!.id;
    rundown.updateItem(id, {
      ingestorStatus: 'error',
      playoutHold: { status: 'error', at: 1 }
    } as never);
    rundown.releaseHold(id);
    expect(row()).toEqual([2_000, 7_000]);
  });
});

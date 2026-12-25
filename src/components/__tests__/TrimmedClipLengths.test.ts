// @vitest-environment happy-dom
//
// A clip has one length, however it got into the rundown. A dragged clip used
// to land with its OUT counted from the end of the file (2-12 s of 40 played
// 2-28 s) until the next library poll put it right.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { invoke } from '@tauri-apps/api/core';
import MediaLibrary from '../MediaLibrary.vue';
import RundownRow from '../RundownRow.vue';
import { useMediaLibraryStore, type LibraryAsset } from '../../stores/mediaLibrary';
import { useRundownStore, type RundownItem } from '../../stores/rundown';
import { savedTrim } from '../../lib/trimController';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), save: vi.fn(), open: vi.fn() }));

const drags: any[] = [];
vi.mock('../../composables/useDragSession', async (original) => ({
  ...(await original<typeof import('../../composables/useDragSession')>()),
  beginLibraryDrag: (params: any) => drags.push(params),
}));

const FILE = 40_000;
const PARENT = '0b9f6a3e-6f0c-4c1e-9a55-1f2d3c4b5a69';

/** What the library holds, and the part of the file that must play. `column` is the TRIM column. */
const cases = [
  { name: 'whole', in: 0, out: FILE, plays: [0, FILE], column: 'FULL' },
  { name: 'whole, no OUT stored', in: 0, out: 0, plays: [0, FILE], column: 'FULL' },
  { name: 'IN only', in: 5_000, out: FILE, plays: [5_000, FILE], column: '0:05→END' },
  { name: 'IN only, no OUT stored', in: 5_000, out: 0, plays: [5_000, FILE], column: '0:05→END' },
  { name: 'OUT only', in: 0, out: 35_000, plays: [0, 35_000], column: '0:00→0:35' },
  { name: 'IN and OUT', in: 2_000, out: 12_000, plays: [2_000, 12_000], column: '0:02→0:12' },
  { name: 'sub-clip', in: 10_000, out: 14_000, plays: [10_000, 14_000], column: '0:10→0:14', parent: PARENT },
];

const assetOf = (c: (typeof cases)[number]): LibraryAsset => ({
  uuid: '9d1c1e52-7a35-4a0e-8f0b-6f2f6f6f0001',
  current_path: 'D:/media/videos/show.mp4',
  display_name: 'Show',
  virtual_folder: '/',
  duration_ms: FILE,
  trim_in_ms: c.in,
  trim_out_ms: c.out,
  rating: '12',
  status: 'ready',
  mezzanine_ok: true,
  fps: 25,
  fpsNum: 25,
  fpsDen: 1,
  total_frames: 1000,
  gop_frames: 25,
  warnings: [],
  parent_uuid: c.parent,
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe.each([{ transcoder: 'on' }, { transcoder: 'off' }])('the length of a clip, transcoder $transcoder', ({ transcoder }) => {
  let store: ReturnType<typeof useRundownStore>;
  let wrapper: ReturnType<typeof mount>;

  async function open(c: (typeof cases)[number]) {
    const asset = assetOf(c);
    const served = { ...asset, trim_out_ms: asset.trim_out_ms, fps_num: 25, fps_den: 1 };
    vi.mocked(invoke).mockImplementation(async (cmd: string, args: any) => {
      if (cmd === 'verify_paths_exist') return Object.fromEntries(args.paths.map((p: string) => [p, true]));
      if (cmd.includes('ingestor') && transcoder === 'off') throw new Error('offline');
      if (cmd === 'list_ingestor_assets') return [served];
      if (cmd === 'resolve_ingestor_asset') return served;
      if (cmd === 'resolve_ingestor_assets_batch') return { [asset.uuid]: served };
      if (cmd === 'get_probe_status') return { running: false, totalCandidates: 0, checked: 0, currentPath: null, error: null };
      return null;
    });
    setActivePinia(createPinia());
    store = useRundownStore();
    const library = useMediaLibraryStore();
    wrapper = mount(MediaLibrary, {
      global: { stubs: { ContextMenu: true, FolderPickerModal: true, TrimPanel: true, RecycleBinModal: true } },
    });
    await flush();
    library.setAssets([asset]);
    await flush();
    return wrapper.get(`[data-asset-id="${asset.uuid}"]`);
  }

  /** Everything that says how long the row is: the engine's trim, the counter and the total. */
  const lengthOf = (row: RundownItem) => ({
    plays: [row.trim_in_ms, row.trim_out_ms],
    points: [row.inPoint, row.outPoint],
    planned: row.plannedDuration,
    file: row.duration_ms,
  });
  const right = (c: (typeof cases)[number]) => ({
    plays: c.plays,
    points: c.plays,
    planned: (c.plays[1]! - c.plays[0]!) / 1000,
    file: FILE,
  });
  const rows = () => store.activeItems;
  const total = (c: (typeof cases)[number], n: number) =>
    expect(store.totalDuration).toBeCloseTo((n * (c.plays[1]! - c.plays[0]!)) / 1000, 6);

  /** The payload of the drag, put in by the call RundownList makes on a drop. */
  async function drag(row: Awaited<ReturnType<typeof open>>) {
    await row.trigger('pointerdown', { button: 0 });
    store.insertLibraryItems({ items: [drags.at(-1).payload], target: { kind: 'append' } });
  }

  beforeEach(() => {
    drags.length = 0;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    wrapper.unmount();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it.each(cases)('$name: the same by drag, by double-click and before the library is read again', async (c) => {
    const row = await open(c);
    await drag(row);
    expect(lengthOf(rows()[0]!)).toEqual(right(c));
    await row.trigger('dblclick');
    expect(lengthOf(rows()[1]!)).toEqual(right(c));
    total(c, 2);
    await flush();
    expect(rows().map(lengthOf)).toEqual([right(c), right(c)]);
  });

  it.each(cases)('$name: a drag and a double-click make the same row', async (c) => {
    const row = await open(c);
    await drag(row);
    await row.trigger('dblclick');
    // A double-click asks the transcoder about its row at once, so the status differs until it answers.
    const [dragged, clicked] = rows().map((r) => ({ ...r, id: '', ingestorStatus: '' }));
    expect(dragged).toEqual(clicked);
  });

  it.each(cases)('$name: the same after duplicate, copy, undo, redo and a saved playlist', async (c) => {
    await drag(await open(c));
    const id = rows()[0]!.id;
    store.duplicateItem(id);
    store.selectItem(id);
    store.copySelectionToClipboard();
    store.pasteClipboardAfterSelection();
    await flush();
    expect(rows().map(lengthOf)).toEqual([right(c), right(c), right(c)]);
    total(c, 3);

    store.undo();
    expect(rows().map(lengthOf)).toEqual([right(c), right(c)]);
    store.redo();
    expect(rows().map(lengthOf)).toEqual([right(c), right(c), right(c)]);

    store.deserializeRundown(JSON.parse(JSON.stringify(store.serializeRundown('list'))));
    expect(rows().map(lengthOf)).toEqual([right(c), right(c), right(c)]);
    await flush();
    expect(rows().map(lengthOf)).toEqual([right(c), right(c), right(c)]);
    total(c, 3);
  });

  it.each(cases)('$name: the TRIM column says what plays', async (c) => {
    await drag(await open(c));
    const row = mount(RundownRow, {
      props: {
        item: rows()[0]!, index: 0, selected: false, playing: false, played: false, nextUp: false, nextUpImminent: false,
        progressPct: 0, progressTone: '' as const, countdown: '', elapsedLabel: '', totalLabel: '', dayLabel: '·',
        atKind: '' as const, atText: '', playProtected: false,
      },
    });
    expect(row.get('.rw-inout').text()).toBe(c.column);
    row.unmount();
  });
});

describe('the TRIM column at the end of the file', () => {
  const column = (over: Partial<RundownItem>) => {
    setActivePinia(createPinia());
    const item = { id: 'a', type: 'video', display_name: 'A', complianceRating: 'none', content_type: 'none', inPoint: 0, outPoint: 0, ...over };
    const row = mount(RundownRow, { props: { item, index: 0, countdown: '', totalLabel: '', dayLabel: '', atKind: '', atText: '' } as any });
    return row.get('.rw-inout').text();
  };

  it('takes an OUT on the last whole frame as the end', () => {
    // 1,000 frames of 25 fps in a file of 40.021 s.
    expect(column({ duration_ms: 40_021, trim_in_ms: 0, trim_out_ms: 40_000, fps: 25 })).toBe('FULL');
    expect(column({ duration_ms: 40_039, trim_in_ms: 0, trim_out_ms: 40_000, fps: 25 })).toBe('FULL');
    expect(column({ duration_ms: 40_000, trim_in_ms: 0, trim_out_ms: 39_960, fps: 25 })).toBe('0:00→0:39');
  });

  it('says what it knows when the length of the file is not known yet', () => {
    expect(column({ duration_ms: 0 })).toBe('FULL');
    // One frame cut from the end, at 29.97.
    expect(column({ duration_ms: 40_040, trim_in_ms: 0, trim_out_ms: 40_007, fps: 30000 / 1001 })).not.toBe('FULL');
    expect(column({ duration_ms: 0, trim_in_ms: 2_000, trim_out_ms: 12_000 })).toBe('0:02→0:12');
  });
});

describe('the trim the trimmer opens with', () => {
  it('is in milliseconds, for a rundown row and for a library item', () => {
    expect(savedTrim({ inPoint: 2_000, outPoint: 12_000, trim_in_ms: 2_000, trim_out_ms: 12_000 }, FILE)).toEqual({ inMs: 2_000, outMs: 12_000 });
    expect(savedTrim({ inPoint: 2_000, outPoint: 12_000 }, FILE)).toEqual({ inMs: 2_000, outMs: 12_000 });
    expect(savedTrim({ inPoint: 0, outPoint: 0 }, FILE)).toEqual({ inMs: 0, outMs: FILE });
    expect(savedTrim(null, 0)).toEqual({ inMs: 0, outMs: 0 });
  });
});

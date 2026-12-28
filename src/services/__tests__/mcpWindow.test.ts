import { beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';

const heard = new Map<string, (event: { payload: any }) => void>();
const invoke = vi.hoisted(() => vi.fn(async (cmd: string, _args?: any): Promise<any> => (cmd === 'mcp_requests' ? [] : null)));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(),
  listen: vi.fn(async (name: string, handler: any) => { heard.set(name, handler); return () => heard.delete(name); }),
}));
vi.mock('../caspar', () => ({
  currentCasparMs: ref(4000), currentCasparDurationMs: ref(10_000), isCasparConnected: ref(true), isCasparPlaying: ref(true), isLiveActive: ref(false),
}));

import { useRundownStore } from '../../stores/rundown';
import { isCasparPlaying } from '../caspar';
import { answerMcp } from '../mcpWindow';

const row = (id: string, more = {}) => ({
  id, type: 'video', filename: 'D:\\media\\secret folder\\' + id + '.mov', path: 'D:\\media\\secret folder\\' + id + '.mov',
  duration_ms: 60_000, trim_in_ms: 10_000, trim_out_ms: 30_000, complianceRating: '12', ...more,
}) as any;

const ask = (what: string) => {
  invoke.mockClear();
  heard.get('mcp://ask')!({ payload: { id: 7, what } });
  const [cmd, args] = invoke.mock.calls[0]!;
  expect([cmd, args.id]).toEqual(['mcp_answer', 7]);
  return args.answer;
};

beforeEach(async () => {
  setActivePinia(createPinia());
  isCasparPlaying.value = true;
  await answerMcp();
});

it('says what plays, what is next and how long, and never where a file is', () => {
  const store = useRundownStore();
  const playlist = store.currentPlaylist!;
  playlist.items = [row('a'), row('b'), row('live', { type: 'live', filename: 'Studio', path: 'DECKLINK 1' }), ...Array.from({ length: 150 }, (_, i) => row(`r${i}`))];
  playlist.currentPlayingIndex = 1;
  store.onAirPlaylistId = playlist.id;
  const before = JSON.stringify(store.playlists);

  const status = ask('status');
  expect(status).toMatchObject({ engineConnected: true, liveButtonOn: false, onAir: { id: 'b', name: 'b.mov', seconds: 20, playedSeconds: 4, leftSeconds: 6, rating: '12' }, next: { id: 'live', seconds: null } });
  const rundown = ask('rundown');
  expect(rundown.rows.slice(0, 3).map((r: any) => [r.id, r.state])).toEqual([['b', 'on_air'], ['live', 'next'], ['r0', 'waiting']]);
  expect([rundown.playedRows, rundown.rows.length, rundown.more]).toEqual([1, 100, 52]);
  expect(JSON.stringify([status, rundown])).not.toMatch(/secret|D:|DECKLINK/);
  expect(JSON.stringify(store.playlists)).toBe(before);

  playlist.items = [row('a'), row('14:00', { type: 'gap' }), row('gone', { ingestorStatus: 'error' }), row('c')];
  playlist.currentPlayingIndex = 0;
  expect(ask('status').next).toMatchObject({ id: 'c' });
  expect(ask('rundown').rows.map((r: any) => [r.state, r.cannotPlay])).toEqual([['on_air', undefined], ['waiting', undefined], ['waiting', true], ['next', undefined]]);

  isCasparPlaying.value = false;
  expect(ask('status')).toMatchObject({ onAir: null, next: null });
  expect(ask('rundown').rows[0]).toMatchObject({ id: 'a', state: 'waiting' });
  expect(ask('anything else')).toBeNull();
});

import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { currentCasparDurationMs, currentCasparMs, isCasparConnected, isCasparPlaying, isLiveActive } from './caspar';
import { useRundownStore, type RundownItem } from '../stores/rundown';

/**
 * What the window tells the MCP server (src-tauri/src/mcp/window.rs) when it asks. Loaded only
 * while the module is on. It reads and never changes anything.
 */
const MAX_ROWS = 100;

const seconds = (ms: number) => Math.max(0, Math.round(ms / 100) / 10);

/** Names and lengths. No path: where the station keeps its files is not for others. */
function rowOf(item: RundownItem, state: 'on_air' | 'next' | 'waiting' | 'played') {
  const end = item.trim_out_ms || item.duration_ms || 0;
  return {
    id: item.id,
    name: (item.display_name || item.filename || '').split(/[\\/]/).pop() ?? '',
    type: item.type,
    state,
    seconds: item.type === 'live' ? null : seconds(end - (item.trim_in_ms ?? 0)),
    rating: item.complianceRating,
  };
}

function onAirRundown() {
  const store = useRundownStore();
  const onAir = store.playlists.find((one) => one.id === store.onAirPlaylistId) ?? null;
  const playlist = onAir ?? store.currentPlaylist;
  const at = onAir && isCasparPlaying.value ? onAir.currentPlayingIndex : -1;
  return { playlist, at };
}

function status() {
  const { playlist, at } = onAirRundown();
  const row = at >= 0 ? playlist?.items[at] : undefined;
  const next = at >= 0 ? playlist?.items[at + 1] : undefined;
  return {
    engineConnected: isCasparConnected.value,
    onAir: row
      ? {
          ...rowOf(row, 'on_air'),
          playedSeconds: seconds(currentCasparMs.value),
          leftSeconds: row.type === 'live' ? null : seconds(currentCasparDurationMs.value - currentCasparMs.value),
        }
      : null,
    next: next ? rowOf(next, 'next') : null,
    liveButtonOn: isLiveActive.value,
  };
}

/** From the row on air on, or from the top when nothing plays. */
function rundown() {
  const { playlist, at } = onAirRundown();
  if (!playlist) return { name: null, rows: [], more: 0 };
  const from = Math.max(0, at);
  const rows = playlist.items.slice(from, from + MAX_ROWS);
  return {
    name: playlist.name,
    playedRows: from,
    rows: rows.map((item, i) => rowOf(item, at < 0 ? 'waiting' : i === 0 ? 'on_air' : i === 1 ? 'next' : 'waiting')),
    more: Math.max(0, playlist.items.length - from - rows.length),
  };
}

export function answerMcp(): Promise<UnlistenFn> {
  return listen<{ id: number; what: string }>('mcp://ask', ({ payload: { id, what } }) => {
    const answer = what === 'status' ? status() : what === 'rundown' ? rundown() : null;
    void invoke('mcp_answer', { id, answer });
  });
}

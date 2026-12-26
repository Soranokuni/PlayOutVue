import { watch } from 'vue';
import { useRundownStore } from '../stores/rundown';
import { advanceNext, engineMode, manualTakeFailure } from './caspar';
import { getActivePlayoutService, isOnAirWithoutRow, isPlayoutPlaying } from './playout';

let lastOrder = 0;

/**
 * PLAY of the operator: the selected row, or the one at `visibleIndex`, of the open playlist or of
 * `playlistId`. Our engine cuts to it, also from another playlist: what is on air stays until its
 * first frame, and for good if it cannot play. The stock engine gets a STOP before another playlist.
 */
export async function playRow(visibleIndex?: number, playlistId?: string): Promise<void> {
    const store = useRundownStore();
    const payload = store.buildPlaybackPayload(visibleIndex, playlistId);
    if (!payload) return;
    const order = ++lastOrder;
    const service = getActivePlayoutService();
    const isFork = engineMode.value === 'fork';
    const onAir = isPlayoutPlaying.value ? store.onAirPlaylist : null;
    const before = isFork && onAir ? { id: onAir.id, index: onAir.currentPlayingIndex } : null;
    try {
        if (!isFork && onAir && onAir.id !== payload.playlistId) {
            await service.stop();
            store.clearOnAirState();
        }
        store.setPlaylistOnAir(payload.playlistId, payload.startVisibleIndex);
        if (store.currentPlaylist?.id === payload.playlistId) {
            store.selectedItemId = store.activeItems[payload.startVisibleIndex]?.id || null;
        }
        await service.play(payload.items as any, payload.startIndex);
    } catch (error) {
        console.error('[Playback] Failed to start playlist', error);
        // A newer PLAY, a STOP, or a clip that was picked up again meanwhile.
        if (order !== lastOrder || store.onAirPlaylistId !== payload.playlistId) return;
        if (before) store.setPlaylistOnAir(before.id, before.index);
        else store.clearOnAirState();
    }
}

/** The rundown ended by itself, and PLAY came where another button was: the press was meant for that one. */
const BUTTONS_SETTLE_MS = 700;
let buttonsMovedAt = -Infinity;
watch([isPlayoutPlaying, isOnAirWithoutRow], ([plays, hasStop], [played, hadStop]) => {
    if ((played && !plays) || (hasStop && !hadStop)) buttonsMovedAt = performance.now();
}, { flush: 'sync' });

/** PLAY of the control bar. */
export async function playFromBar(): Promise<void> {
    if (performance.now() - buttonsMovedAt >= BUTTONS_SETTLE_MS) await playRow();
}

/** STOP of the operator. A PLAY right after it is meant. */
export async function stopFromScreen(): Promise<void> {
    const order = lastOrder;
    const stopping = getActivePlayoutService().stop({ lowerGraphics: true });
    buttonsMovedAt = -Infinity;
    await stopping;
    // Not over the row of a PLAY that came meanwhile.
    if (order === lastOrder) useRundownStore().clearOnAirState();
}

/** The row of the take that is held, if its playlist is not the one on air. */
function failedRowOfAnotherPlaylist() {
    const store = useRundownStore();
    const id = manualTakeFailure.value?.itemId;
    const playlist = store.playlists.find((list) => list.items.some((item) => item.id === id));
    if (!playlist || !store.onAirPlaylistId || playlist.id === store.onAirPlaylistId) return null;
    return { playlist, index: playlist.items.findIndex((item) => item.id === id) };
}

/** Retry of a take that is held. */
export async function retryFailedTake(): Promise<void> {
    const row = failedRowOfAnotherPlaylist();
    manualTakeFailure.value = null;
    if (row) await playRow(row.index, row.playlist.id);
    else await getActivePlayoutService().take?.();
}

/** Skip of a take that is held: what follows that row, in its own playlist. */
export async function skipFailedTake(): Promise<void> {
    const row = failedRowOfAnotherPlaylist();
    manualTakeFailure.value = null;
    if (!row) return advanceNext(false, null, true);
    const next = row.playlist.items.findIndex((item, index) => index > row.index && item.type !== 'gap' && item.ingestorStatus !== 'error');
    // Nothing follows it: what is on air goes on.
    if (next !== -1) await playRow(next, row.playlist.id);
}

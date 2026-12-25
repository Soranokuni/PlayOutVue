import { defineStore } from 'pinia';
import { createDeferredJsonPersistence } from '../lib/persistenceStorage';
import { v4 as uuidv4 } from 'uuid';
import { invoke } from '@tauri-apps/api/core';
import { computed, shallowRef, triggerRef, ref, watch, toRaw } from 'vue';
import type { LibraryIndicator } from './mediaDefaults';
import { parseContentType, effectiveContentType, legacyIndicatorFor, type ContentType } from '../lib/contentTypes';
import { useIngestorStatusStore } from './ingestorStatus';
import { playStartTime, casparPlayoutService } from '../services/caspar';
import { useMediaLibraryStore } from './mediaLibrary';
import { clampTrimIn, clampTrimOut } from '../utils/frameMath';
import { savePlaybackState, loadPlaybackState, clearPlaybackState } from '../lib/playbackPersistence';
import { applyWeekdayAnchor, parseClockAnchor, formatClockTime, weekdayLabel } from '../utils/timeFormat';
import { parseDescriptorsFromText, type ContentDescriptorId } from '../lib/greekCompliance';

export type ComplianceRating = 'none' | 'k' | '8' | '12' | '16' | '18';
export type RundownItemType = 'video' | 'live' | 'graphic' | 'gap';
export type IngestorStatus = 'idle' | 'processing' | 'ready' | 'error' | 'missing';

export interface RundownItem {
    id: string;
    type: RundownItemType;
    playoutvueId?: string;
    uuid?: string;
    path: string;
    displayPath: string;
    shortPath: string;
    filename: string;
    libraryIndicator: LibraryIndicator;
    /** Physical file duration in whole or fractional seconds. Display source of truth. */
    duration: number;
    seek: number;
    length: number;
    inPoint: number;
    outPoint: number;
    plannedDuration: number;
    note: string;
    complianceRating: ComplianceRating;
    complianceDescriptors: string[];
    complianceText: string;
    hardStartTime?: string;
    ingestorStatus: IngestorStatus;
    display_name?: string;
    virtual_folder?: string;
    current_path?: string;
    /** Physical file duration in milliseconds. Canonical value from ingestor API. */
    duration_ms?: number;
    trim_in_ms?: number;
    trim_out_ms?: number;
    tp_flag?: boolean;
    content_type?: ContentType;
    timeline?: Array<{ start: number; end: number; text: string }>;
    fps?: number;
    fps_num?: number;
    fps_den?: number;
    mezzanine_ok?: boolean;
    total_frames?: number;
    gop_frames?: number;
    keyframe_safe_start_ms?: number;
    warnings?: string[];
    parentAssetUuid?: string;
    virtualSubclip?: boolean;
    persistenceState?: 'persisted' | 'local-only';
    /**
     * Set when playout or the operator took the row out of the chain
     * (`ingestorStatus` 'error' = skip, 'missing' = hold). The library
     * reconcile keeps that status instead of putting the row back to ready
     * every 30 s; it clears only on an explicit status change (Re-enable) or
     * when the asset is re-published under a new path.
     */
    playoutHold?: { status: 'error' | 'missing'; at: number };
}

export interface TrimWarningNotice {
    filename: string;
    deltaSeconds: number;
    updatedCount: number;
    timestamp: number;
}

export type InsertionTarget =
  | { kind: 'before'; targetItemId: string }
  | { kind: 'after'; targetItemId: string }
  | { kind: 'append' };

export type MoveFailureReason =
  | 'empty-operation'
  | 'moving-items-not-found'
  | 'invalid-target'
  | 'no-op';

export interface MoveResult {
  changed: boolean;
  movedItemIds: string[];
  target: InsertionTarget;
  newItems: RundownItem[];
  reason?: MoveFailureReason;
}

export function calculateMove(
    currentItems: RundownItem[],
    itemIds: string[],
    target: InsertionTarget
): MoveResult {
    if (!itemIds.length || !currentItems.length) {
        return { changed: false, movedItemIds: [], target, newItems: currentItems, reason: 'empty-operation' };
    }

    const movingSet = new Set(itemIds);
    const movingItems = currentItems.filter(i => movingSet.has(i.id));
    if (!movingItems.length) {
        return { changed: false, movedItemIds: [], target, newItems: currentItems, reason: 'moving-items-not-found' };
    }

    if (target.kind !== 'append') {
        const targetExists = currentItems.some(i => i.id === target.targetItemId);
        if (!targetExists || movingSet.has(target.targetItemId)) {
            return {
                changed: false,
                movedItemIds: movingItems.map(i => i.id),
                target,
                newItems: currentItems,
                reason: 'invalid-target'
            };
        }
    }

    const filteredList = currentItems.filter(i => !movingSet.has(i.id));

    let insertIndex = filteredList.length;
    if (target.kind === 'before') {
        const idx = filteredList.findIndex(i => i.id === target.targetItemId);
        if (idx >= 0) insertIndex = idx;
    } else if (target.kind === 'after') {
        const idx = filteredList.findIndex(i => i.id === target.targetItemId);
        if (idx >= 0) insertIndex = idx + 1;
    }

    const newItems = [...filteredList];
    newItems.splice(insertIndex, 0, ...movingItems);

    const changed = currentItems.length !== newItems.length ||
        currentItems.some((item, index) => item.id !== newItems[index]?.id);

    return {
        changed,
        movedItemIds: movingItems.map(i => i.id),
        target,
        newItems,
        reason: changed ? undefined : 'no-op'
    };
}


export interface RundownPlaylist {
    id: string;
    name: string;
    created: number;
    items: RundownItem[];
    selectedItemId: string | null;
    currentPlayingIndex: number;
    playStartVisibleIndex: number;
    startFromTime: string;
    startFromWeekday: number;
}

export interface PlaylistFile {
    version: '1.0' | '1.1';
    name: string;
    created: number;
    items: Partial<RundownItem>[];
    startFromTime?: string;
    startFromWeekday?: number;
}

export interface OptimizedPlaylistItem {
    t: 'v' | 'l' | 'g' | 'x';
    pid?: string;
    p?: string;
    dp?: string;
    s?: string;
    f?: string;
    i?: LibraryIndicator;
    d?: number;
    k?: number;
    l?: number;
    in?: number;
    out?: number;
    pd?: number;
    /** C-2: the file length in ms. `d` is the trimmed length in seconds. */
    dms?: number;
    /** C-2: the effective trim in / out, ms from the file start. */
    ti?: number;
    to?: number;
    n?: string;
    cr?: ComplianceRating;
    cd?: string[];
    ct?: string;
    hs?: string;
    igs?: string;
    tp?: boolean;
    cot?: ContentType;
    tl?: Array<{ start: number; end: number; text: string }>;
}

export interface OptimizedPlaylistFile {
    format: 'playout-list';
    version: 2;
    playlist: {
        name: string;
        created: number;
        startFromTime?: string;
        startFromWeekday?: number;
    };
    items: OptimizedPlaylistItem[];
}

export type AnyPlaylistFile = PlaylistFile | OptimizedPlaylistFile;

/**
 * The shape `reconcileWithLibrary` needs from a library snapshot. Structurally
 * a subset of `LibraryAsset` (mediaLibrary.ts), declared here so the rundown
 * store does not have to import from the store that calls it.
 */
export interface ReconcileAsset {
    uuid: string;
    current_path: string;
    display_name?: string;
    virtual_folder?: string;
    duration_ms: number;
    trim_in_ms: number;
    trim_out_ms: number;
    status?: string;
    mezzanine_ok?: boolean;
    fps?: number;
    fpsNum?: number;
    fpsDen?: number;
    total_frames?: number;
    gop_frames?: number;
    keyframe_safe_start_ms?: number;
    warnings?: string[];
}

type RundownDraft = Omit<RundownItem, 'id' | 'inPoint' | 'outPoint' | 'plannedDuration' | 'note' | 'complianceRating' | 'complianceDescriptors' | 'complianceText' | 'hardStartTime' | 'displayPath' | 'ingestorStatus'>
    & Partial<Pick<RundownItem, 'inPoint' | 'outPoint' | 'plannedDuration' | 'note' | 'complianceRating' | 'complianceDescriptors' | 'complianceText' | 'hardStartTime' | 'displayPath' | 'ingestorStatus'>>;

const defaultPlaylistName = (index: number) => `Playlist ${index}`;

const toCompactType = (type: RundownItemType): OptimizedPlaylistItem['t'] => {
    if (type === 'video') return 'v';
    if (type === 'live') return 'l';
    if (type === 'graphic') return 'g';
    return 'x';
};

const fromCompactType = (type: OptimizedPlaylistItem['t']): RundownItemType => {
    if (type === 'v') return 'video';
    if (type === 'l') return 'live';
    if (type === 'g') return 'graphic';
    return 'gap';
};

const normalizeWeekday = (value: number) => {
    if (!Number.isInteger(value)) {
        return new Date().getDay();
    }

    const normalized = value % 7;
    return normalized < 0 ? normalized + 7 : normalized;
};

const normalizeTimeString = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return '';

    const match = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return '';

    const hours = Number.parseInt(match[1]!, 10);
    const minutes = Number.parseInt(match[2]!, 10);
    const seconds = Number.parseInt(match[3] || '0', 10);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
        return '';
    }

    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}${seconds ? `:${String(seconds).padStart(2, '0')}` : ''}`;
};

const filenameFromPath = (value: string) => {
    const normalized = value.replace(/\\/g, '/');
    return normalized.split('/').pop() || value;
};

export interface BroadcastMetadata {
    ageRating: ComplianceRating;
    tpFlag: boolean;
    contentType: ContentType;
    timeline: Array<{ start: number; end: number; text: string }>;
    advisoryText?: string;
    descriptors?: ContentDescriptorId[];
}

export const parseBroadcastRating = (ratingStr: string | null | undefined): BroadcastMetadata => {
    const raw = (ratingStr || '').trim();
    if (!raw) {
        return { ageRating: 'none', tpFlag: false, contentType: 'none', timeline: [], advisoryText: '', descriptors: [] };
    }
    const parts = raw.split('|');
    const age = mapApiRatingToCompliance(parts[0]);
    if (parts.length === 1) {
        return { ageRating: age, tpFlag: false, contentType: 'none', timeline: [], advisoryText: '', descriptors: [] };
    }
    const tpFlag = (parts[1] || '').toUpperCase() === 'TP';
    const contentType = parseContentType(parts[2]);
    
    let timeline: BroadcastMetadata['timeline'] = [];
    if (parts[3]) {
        try {
            timeline = JSON.parse(parts[3]);
            if (!Array.isArray(timeline)) {
                timeline = [];
            }
        } catch (e) {
            console.warn('Failed to parse timeline JSON from rating:', parts[3], e);
        }
    }
    const advisoryText = timeline[0]?.text || '';
    const descriptors = parseDescriptorsFromText(advisoryText);
    return { ageRating: age, tpFlag, contentType, timeline, advisoryText, descriptors };
};

export const getMetadataFromAssetResponse = (asset: { rating?: string | null, tp?: string | null }): BroadcastMetadata => {
    let rating = asset.rating || '';
    const tp = asset.tp || 'None';
    if (!rating.includes('|')) {
        const age = mapApiRatingToCompliance(rating);
        const tpFlag = tp.toUpperCase() === 'TP';
        return {
            ageRating: age,
            tpFlag: tpFlag,
            contentType: 'none',
            timeline: [],
            advisoryText: ''
        };
    }
    return parseBroadcastRating(rating);
};

export const serializeBroadcastRating = (meta: BroadcastMetadata): string => {
    const age = (meta.ageRating || 'none').toUpperCase();
    const tp = meta.tpFlag ? 'TP' : 'NONE';
    const content = (meta.contentType || 'none').toUpperCase();
    const timelineStr = JSON.stringify(meta.timeline || []);
    return `${age}|${tp}|${content}|${timelineStr}`;
};

const mapApiRatingToCompliance = (rating: string | undefined | null): ComplianceRating => {
    const lower = (rating || '').toLowerCase();
    if (lower === 'k' || lower === '8' || lower === '12' || lower === '16' || lower === '18') {
        return lower as ComplianceRating;
    }
    return 'none';
};

const makePlaylistRecord = (index: number, name?: string): RundownPlaylist => ({
    id: uuidv4(),
    name: name?.trim() || defaultPlaylistName(index),
    created: Date.now(),
    items: [],
    selectedItemId: null,
    currentPlayingIndex: -1,
    playStartVisibleIndex: -1,
    startFromTime: '',
    startFromWeekday: new Date().getDay()
});

const makeGapMarkerRecord = (time: string): RundownItem => ({
    id: uuidv4(),
    type: 'gap',
    path: '',
    displayPath: '',
    shortPath: '',
    filename: `Start @ ${normalizeTimeString(time) || time.trim()}`,
    libraryIndicator: 'none',
    duration: 0,
    seek: 0,
    length: 0,
    inPoint: 0,
    outPoint: 0,
    plannedDuration: 0,
    note: '',
    complianceRating: 'none',
    complianceDescriptors: [],
    complianceText: '',
    hardStartTime: normalizeTimeString(time) || time.trim(),
    ingestorStatus: 'idle',
    tp_flag: false,
    content_type: 'none'
});

export const useRundownStore = defineStore('rundown', () => {
    const initialPlaylist = makePlaylistRecord(1, 'Rundown');
    const playlists = shallowRef<RundownPlaylist[]>([initialPlaylist]);
    const activePlaylistId = ref(initialPlaylist.id);
    const onAirPlaylistId = ref<string | null>(null);

    /**
     * Paths the last `verifyRundownPaths` found absent. The registry can call
     * an asset `ready` while the playout machine cannot see its file; without
     * this, every poll set such a row `ready` (re-arming the on-air queue)
     * and the disk check set it `missing` again.
     */
    let missingOnDisk = new Set<string>();
    /** The registry's status for a row, unless this machine cannot open its file. */
    const statusFromRegistry = (path: string | undefined, status: IngestorStatus): IngestorStatus =>
        path && missingOnDisk.has(path.trim()) ? 'missing' : status;

    const activePlayingUuid = ref<string | null>(null);
    // PERF-PLAN PR B: the progress loop writes these 4x a second. As store
    // state, every write fired the persist plugin's deep watch over all
    // playlists; they are returned as getters instead (see the return block).
    const playbackProgressPct = ref<number>(0);
    const playbackCountdownStr = ref<string>('');
    const updateTrigger = ref(0);

    const selectedItemIds = ref<string[]>([]);
    const selectionAnchorId = ref<string | null>(null);
    const clipboardItems = ref<RundownItem[]>([]);
    const undoStack = ref<RundownItem[][]>([]);
    const redoStack = ref<RundownItem[][]>([]);
    const isRundownLocked = ref(false);

    const toggleRundownLock = () => {
        isRundownLocked.value = !isRundownLocked.value;
    };


    const updatePlaylistState = (playlistId: string, updates: Partial<RundownPlaylist>) => {
        const playlistIndex = playlists.value.findIndex((p) => p.id === playlistId);
        if (playlistIndex === -1) return;

        const playlist = playlists.value[playlistIndex]!;
        const keys = Object.keys(updates) as Array<keyof RundownPlaylist>;
        const changedKeys = keys.filter((k) => playlist[k] !== updates[k]);
        if (changedKeys.length === 0) return;

        const updatedPlaylist = {
            ...playlist,
            ...updates
        };
        const nextPlaylists = [...playlists.value];
        nextPlaylists[playlistIndex] = updatedPlaylist;
        playlists.value = nextPlaylists;
        triggerRef(playlists);
    };

    const triggerNuclearReactivity = (playlistId: string, newItems: RundownItem[]) => {
        updatePlaylistState(playlistId, { items: [...newItems] });
    };

    let playbackInterval: ReturnType<typeof setInterval> | null = null;
    let visibilityCleanup: (() => void) | null = null;
    // Keep persistence in wall-clock epoch milliseconds, but drive the live
    // progress loop from a monotonic clock so NTP/DST/manual clock changes
    // cannot make the on-air countdown jump backwards or freeze.
    let playbackStartTime = 0;
    let playbackStartMonotonicMs = 0;
    let playbackDurationMs = 0;

    const monotonicNow = () => typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();

    let lastProgressTimerItemId = '';
    let lastProgressTimerStartedAt = 0;

    const startPlaybackProgressTimer = (itemId: string, durationMs: number, startTime = Date.now()) => {
        const now = Date.now();
        if (lastProgressTimerItemId === itemId && now - lastProgressTimerStartedAt < 1000) {
            return;
        }
        lastProgressTimerItemId = itemId;
        lastProgressTimerStartedAt = now;

        stopPlaybackProgressTimer();
        activePlayingUuid.value = itemId;
        playbackProgressPct.value = 0;
        playbackCountdownStr.value = formatCountdown(durationMs);

        const epochNow = Date.now();
        playbackStartTime = startTime;
        playbackStartMonotonicMs = monotonicNow() - Math.max(0, epochNow - startTime);
        playbackDurationMs = durationMs;

        savePlaybackState(itemId, playbackStartTime, durationMs);

        const progressLoop = () => {
            if (!activePlayingUuid.value || playbackDurationMs <= 0) {
                stopPlaybackProgressTimer();
                return;
            }
            const elapsed = monotonicNow() - playbackStartMonotonicMs;
            const pct = Math.min(100, Math.max(0, (elapsed / playbackDurationMs) * 100));
            playbackProgressPct.value = pct;

            const remaining = Math.max(0, playbackDurationMs - elapsed);
            playbackCountdownStr.value = formatCountdown(remaining);

            if (elapsed >= playbackDurationMs) {
                playbackProgressPct.value = 100;
                playbackCountdownStr.value = '-00:00';
                stopPlaybackProgressTimer();
            }
        };

        progressLoop();
        playbackInterval = setInterval(progressLoop, 250);

        const onVisChange = () => {
            if (!activePlayingUuid.value) return;
            if (document.hidden) {
                if (playbackInterval) { clearInterval(playbackInterval); playbackInterval = null; }
            } else {
                if (!playbackInterval) playbackInterval = setInterval(progressLoop, 250);
            }
        };
        document.addEventListener('visibilitychange', onVisChange);
        visibilityCleanup = () => document.removeEventListener('visibilitychange', onVisChange);
    };

    const stopPlaybackProgressTimer = () => {
        if (playbackInterval) {
            clearInterval(playbackInterval);
            playbackInterval = null;
        }
        if (visibilityCleanup) {
            visibilityCleanup();
            visibilityCleanup = null;
        }
        activePlayingUuid.value = null;
        playbackProgressPct.value = 0;
        playbackCountdownStr.value = '';

        lastProgressTimerItemId = '';
        lastProgressTimerStartedAt = 0;

        clearPlaybackState();
    };

    const restorePlaybackState = () => {
        const state = loadPlaybackState();
        if (!state) return;

        const elapsed = Date.now() - state.startTimestamp;
        if (elapsed < state.durationMs) {
            startPlaybackProgressTimer(state.uuid, state.durationMs, state.startTimestamp);
        } else {
            clearPlaybackState();
        }
    };

    const formatCountdown = (ms: number): string => {
        const totalSec = Math.ceil(ms / 1000);
        const min = Math.floor(totalSec / 60);
        const sec = totalSec % 60;
        return `-${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    };

    const getPlaylistById = (playlistId?: string | null) => {
        if (!playlistId) return null;
        return playlists.value.find((playlist) => playlist.id === playlistId) || null;
    };

    const currentPlaylist = computed(() => getPlaylistById(activePlaylistId.value) || playlists.value[0]);
    const onAirPlaylist = computed(() => getPlaylistById(onAirPlaylistId.value));

    const activeItems = computed<RundownItem[]>({
        get: () => currentPlaylist.value?.items || [],
        set: (items) => {
            if (!currentPlaylist.value) return;
            updatePlaylistState(currentPlaylist.value.id, { items: [...items] });
        }
    });

    const selectedItemId = computed<string | null>({
        get: () => currentPlaylist.value?.selectedItemId || null,
        set: (value) => {
            if (!currentPlaylist.value || currentPlaylist.value.selectedItemId === value) return;
            updatePlaylistState(currentPlaylist.value.id, { selectedItemId: value });
        }
    });

    const currentPlayingIndex = computed<number>({
        get: () => currentPlaylist.value?.currentPlayingIndex ?? -1,
        set: (value) => {
            if (!currentPlaylist.value) return;
            updatePlaylistState(currentPlaylist.value.id, { currentPlayingIndex: value });
        }
    });

    const currentPlaylistName = computed(() => currentPlaylist.value?.name || 'Rundown');
    const currentPlaylistStartFrom = computed<string>({
        get: () => currentPlaylist.value?.startFromTime || '',
        set: (value) => {
            if (!currentPlaylist.value) return;
            updatePlaylistState(currentPlaylist.value.id, { startFromTime: normalizeTimeString(value) });
        }
    });
    const currentPlaylistStartWeekday = computed<number>({
        get: () => currentPlaylist.value?.startFromWeekday ?? new Date().getDay(),
        set: (value) => {
            if (!currentPlaylist.value) return;
            updatePlaylistState(currentPlaylist.value.id, { startFromWeekday: normalizeWeekday(value) });
        }
    });

    // PERF F-04: O(1) id -> index for the active playlist. `activeItems` only
    // yields a new array on structural mutations (updatePlaylistState +
    // triggerRef), so this rebuilds at most once per mutation instead of a
    // linear scan per keypress/drag step. First occurrence wins, matching
    // Array#findIndex should an id ever be duplicated.
    const activeIndexById = computed(() => {
        const map = new Map<string, number>();
        const items = activeItems.value;
        for (let i = 0; i < items.length; i++) {
            const id = items[i]!.id;
            if (!map.has(id)) map.set(id, i);
        }
        return map;
    });
    const indexOfActiveItem = (id: string | null | undefined): number =>
        id ? (activeIndexById.value.get(id) ?? -1) : -1;

    const isCurrentPlaylistOnAir = computed(() => !!currentPlaylist.value && currentPlaylist.value.id === onAirPlaylistId.value);
    const canScheduleCurrentPlaylist = computed(() => !isCurrentPlaylistOnAir.value);

    const selectedItem = computed(() =>
        currentPlaylist.value?.items.find((item) => item.id === selectedItemId.value) || null
    );

    const nextPlayableItem = computed<RundownItem | null>(() => {
        const playlist = onAirPlaylist.value || currentPlaylist.value;
        if (!playlist || !playlist.items.length) return null;

        const currentIndex = playlist.currentPlayingIndex >= 0
            ? playlist.currentPlayingIndex
            : (playlist.selectedItemId ? playlist.items.findIndex((item) => item.id === playlist.selectedItemId) : -1);

        const startSearch = currentIndex >= 0 ? currentIndex + 1 : 0;
        for (let i = startSearch; i < playlist.items.length; i++) {
            const item = playlist.items[i];
            if (item && item.type !== 'gap') {
                return item;
            }
        }
        return null;
    });

    const totalDuration = computed(() =>
        (currentPlaylist.value?.items || []).reduce((acc, item) => {
            if (item.type === 'gap') return acc;
            if (item.type === 'live') return acc + (item.plannedDuration || item.duration || 0);
            const totalMs = item.duration_ms || (item.duration ? item.duration * 1000 : 0);
            const inMs = item.trim_in_ms ?? item.inPoint ?? 0;
            const outMs = item.trim_out_ms ?? (item.outPoint > 0 ? item.outPoint : totalMs);
            const durationMs = (outMs > inMs && inMs >= 0) ? (outMs - inMs) : totalMs;
            return acc + durationMs / 1000;
        }, 0)
    );

    const parseFps = (rFrameRate?: string): number => {
        if (!rFrameRate) return 25;
        const parts = rFrameRate.split('/');
        if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
            const num = parseFloat(parts[0]);
            const den = parseFloat(parts[1]);
            if (num > 0 && den > 0) return Math.round((num / den) * 100) / 100;
        }
        const val = parseFloat(rFrameRate);
        return val > 0 ? val : 25;
    };

    const makeItem = (item: RundownDraft): RundownItem => {
        const totalMs = (item as any).duration_ms || (item.duration ? item.duration * 1000 : 0);
        let inPoint = item.inPoint && item.inPoint > 0 ? item.inPoint : 0;
        let outPoint = item.outPoint && item.outPoint > inPoint ? item.outPoint : totalMs;

        if (item.mezzanine_ok) {
            const geo = {
                fps: item.fps || 25,
                totalFrames: item.total_frames || 0,
                gopFrames: item.gop_frames || 25,
                keyframeSafeStartMs: item.keyframe_safe_start_ms || 0,
                mezzanineOk: true
            };
            inPoint = clampTrimIn(inPoint, geo);
            outPoint = clampTrimOut(outPoint, geo);
        }

        const plannedDuration = item.plannedDuration && item.plannedDuration > 0
            ? item.plannedDuration
            : (outPoint > inPoint ? (outPoint - inPoint) / 1000 : (item.duration || 0));

        let trim_in_ms = (item as any).trim_in_ms !== undefined ? (item as any).trim_in_ms : inPoint;
        let trim_out_ms = (item as any).trim_out_ms !== undefined && (item as any).trim_out_ms > 0
            ? (item as any).trim_out_ms 
            : (outPoint > 0 ? outPoint : totalMs);

        if (item.mezzanine_ok) {
            const geo = {
                fps: item.fps || 25,
                totalFrames: item.total_frames || 0,
                gopFrames: item.gop_frames || 25,
                keyframeSafeStartMs: item.keyframe_safe_start_ms || 0,
                mezzanineOk: true
            };
            trim_in_ms = clampTrimIn(trim_in_ms, geo);
            trim_out_ms = clampTrimOut(trim_out_ms, geo);
        }

        return {
            ...item,
            id: uuidv4(),
            inPoint,
            outPoint,
            plannedDuration,
            note: item.note || '',
            complianceRating: item.complianceRating || 'none',
            complianceDescriptors: item.complianceDescriptors || [],
            complianceText: item.complianceText || '',
            hardStartTime: item.hardStartTime || '',
            displayPath: (item as any).displayPath || item.path || '',
            ingestorStatus: (item as any).ingestorStatus || (item.mezzanine_ok ? 'ready' : 'idle'),
            playoutvueId: (item as any).playoutvueId || (item as any).uuid || (item as any).id || undefined,
            display_name: (item as any).display_name || item.filename || '',
            virtual_folder: (item as any).virtual_folder || '',
            current_path: (item as any).current_path || item.path || '',
            duration_ms: totalMs,
            trim_in_ms,
            trim_out_ms,
            tp_flag: (item as any).tp_flag || false,
            content_type: (item as any).content_type || 'none',
            mezzanine_ok: item.mezzanine_ok,
            fps: item.fps,
            fps_num: (item as any).fps_num || (item as any).fpsNum,
            fps_den: (item as any).fps_den || (item as any).fpsDen,
            total_frames: item.total_frames,
            gop_frames: item.gop_frames,
            keyframe_safe_start_ms: item.keyframe_safe_start_ms,
            warnings: item.warnings || (item as any).warnings || [],
        };
    };

    const hydrateItem = (item: Partial<RundownItem>): RundownItem => {
        if (item.type === 'gap') {
            const marker = makeGapMarkerRecord(item.hardStartTime || item.filename || '00:00');
            return {
                ...marker,
                id: uuidv4(),
                filename: item.filename || marker.filename,
                hardStartTime: marker.hardStartTime,
                display_name: item.filename || marker.filename,
                current_path: '',
                virtual_folder: '',
                duration_ms: 0,
                trim_in_ms: 0,
                trim_out_ms: 0,
            };
        }

        const duration = item.duration || 0;
        const totalMs = item.duration_ms || (duration * 1000);
        let inPoint = item.inPoint || 0;
        let outPoint = item.outPoint || totalMs;

        if (item.mezzanine_ok) {
            const geo = {
                fps: item.fps || 25,
                totalFrames: item.total_frames || 0,
                gopFrames: item.gop_frames || 25,
                keyframeSafeStartMs: item.keyframe_safe_start_ms || 0,
                mezzanineOk: true
            };
            inPoint = clampTrimIn(inPoint, geo);
            outPoint = clampTrimOut(outPoint, geo);
        }

        let trim_in_ms = item.trim_in_ms || inPoint;
        let trim_out_ms = item.trim_out_ms !== undefined && item.trim_out_ms > 0
            ? item.trim_out_ms
            : (outPoint > 0 ? outPoint : totalMs);

        if (item.mezzanine_ok) {
            const geo = {
                fps: item.fps || 25,
                totalFrames: item.total_frames || 0,
                gopFrames: item.gop_frames || 25,
                keyframeSafeStartMs: item.keyframe_safe_start_ms || 0,
                mezzanineOk: true
            };
            trim_in_ms = clampTrimIn(trim_in_ms, geo);
            trim_out_ms = clampTrimOut(trim_out_ms, geo);
        }

        return {
            id: uuidv4(),
            type: (item.type as RundownItemType) || 'video',
            playoutvueId: item.playoutvueId || undefined,
            path: item.path || '',
            displayPath: (item as any).displayPath || item.path || '',
            shortPath: item.shortPath || '',
            filename: item.filename || 'Untitled',
            libraryIndicator: item.libraryIndicator || 'none',
            duration,
            seek: item.seek || 0,
            length: item.length || 0,
            inPoint,
            outPoint,
            plannedDuration: item.plannedDuration || duration,
            note: item.note || '',
            complianceRating: item.complianceRating || 'none',
            complianceDescriptors: Array.isArray(item.complianceDescriptors) ? item.complianceDescriptors : [],
            complianceText: item.complianceText || '',
            hardStartTime: '',
            ingestorStatus: (item as any).ingestorStatus || 'idle',
            display_name: item.display_name || item.filename || 'Untitled',
            virtual_folder: item.virtual_folder || '',
            current_path: item.current_path || item.path || '',
            duration_ms: totalMs,
            trim_in_ms,
            trim_out_ms,
            tp_flag: item.tp_flag || false,
            content_type: effectiveContentType(item.content_type, item.libraryIndicator),
            timeline: item.timeline || [],
            mezzanine_ok: item.mezzanine_ok,
            fps: item.fps,
            fps_num: item.fps_num,
            fps_den: item.fps_den,
            total_frames: item.total_frames,
            gop_frames: item.gop_frames,
            keyframe_safe_start_ms: item.keyframe_safe_start_ms,
            warnings: item.warnings,
        };
    };

    const isGapItem = (item: RundownItem | null | undefined) => item?.type === 'gap';

    const getPlayableItems = (playlistId = activePlaylistId.value) =>
        (getPlaylistById(playlistId)?.items || []).filter((item) => !isGapItem(item));

    /// Push a playlist's playable items to the playout engine's queue snapshot,
    /// but only when that playlist is the one on air (audit T0-3). Editing or
    /// loading an offline tab must never replace the live queue: the engine
    /// would lose the on-air UUID and STOP at the next EOF. When nothing is on
    /// air the queue is only a preview snapshot and any playlist may update it.
    const syncPlayoutQueue = (playlistId: string) => {
        const onAir = onAirPlaylistId.value;
        if (onAir && onAir !== playlistId) return false;
        casparPlayoutService.refreshQueue?.(getPlayableItems(playlistId) as any)?.catch?.((error: unknown) => {
            console.error('[Rundown] Failed to sync playout queue', error);
        });
        return true;
    };

    const normalizeVisibleStartIndex = (playlistId: string, visibleIndex: number) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist || !playlist.items.length) return -1;

        const startIndex = Math.max(0, Math.min(visibleIndex, playlist.items.length - 1));
        for (let index = startIndex; index < playlist.items.length; index += 1) {
            if (!isGapItem(playlist.items[index])) return index;
        }
        for (let index = startIndex - 1; index >= 0; index -= 1) {
            if (!isGapItem(playlist.items[index])) return index;
        }
        return -1;
    };

    const resolvePlayableStartIndex = (playlistId: string, visibleIndex: number) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return -1;

        const normalizedVisibleIndex = normalizeVisibleStartIndex(playlistId, visibleIndex);
        if (normalizedVisibleIndex < 0) return -1;

        let playableIndex = 0;
        for (let index = 0; index < playlist.items.length; index += 1) {
            if (isGapItem(playlist.items[index])) continue;
            if (index === normalizedVisibleIndex) return playableIndex;
            playableIndex += 1;
        }

        return -1;
    };

    const mapPlayableIndexToVisible = (playlistId: string, playableIndex: number) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return -1;

        let currentPlayableIndex = 0;
        for (let index = 0; index < playlist.items.length; index += 1) {
            if (isGapItem(playlist.items[index])) continue;
            if (currentPlayableIndex === playableIndex) return index;
            currentPlayableIndex += 1;
        }

        return -1;
    };

    const buildPlaybackPayload = (visibleIndex?: number) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return null;

        const items = getPlayableItems(playlist.id);
        if (!items.length) return null;

        const selectedIndex = visibleIndex
            ?? (playlist.selectedItemId ? playlist.items.findIndex((item) => item.id === playlist.selectedItemId) : 0);
        const normalizedVisibleIndex = normalizeVisibleStartIndex(playlist.id, selectedIndex >= 0 ? selectedIndex : 0);
        const startIndex = resolvePlayableStartIndex(playlist.id, normalizedVisibleIndex >= 0 ? normalizedVisibleIndex : 0);
        if (normalizedVisibleIndex < 0 || startIndex < 0) return null;

        return {
            playlistId: playlist.id,
            items,
            startIndex,
            startVisibleIndex: normalizedVisibleIndex
        };
    };

    const addItem = (item: RundownDraft, playlistId = activePlaylistId.value) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;
        const newItem = makeItem(item);
        const newItems = [...playlist.items, newItem];
        triggerNuclearReactivity(playlist.id, newItems);
        updateTrigger.value += 1;
        if (newItem.playoutvueId && newItem.type !== 'gap') {
            resolveAssetFromApi(newItem.id, playlist.id);
        }
    };

    const insertItemAt = (index: number, item: RundownDraft, playlistId = activePlaylistId.value) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;
        const nextIndex = Math.max(0, Math.min(index, playlist.items.length));
        const newItem = makeItem(item);
        const newItems = [...playlist.items];
        newItems.splice(nextIndex, 0, newItem);

        let newCurrentPlayingIndex = playlist.currentPlayingIndex;
        if (playlist.id === onAirPlaylistId.value && nextIndex <= newCurrentPlayingIndex && newCurrentPlayingIndex >= 0) {
            newCurrentPlayingIndex += 1;
        }

        updatePlaylistState(playlist.id, {
            items: newItems,
            currentPlayingIndex: newCurrentPlayingIndex
        });
        updateTrigger.value += 1;
        if (newItem.playoutvueId && newItem.type !== 'gap') {
            resolveAssetFromApi(newItem.id, playlist.id);
        }
    };

    const addGapMarker = (time: string, index?: number) => {
        const playlist = currentPlaylist.value;
        const normalizedTime = normalizeTimeString(time);
        if (!playlist || !normalizedTime || !canScheduleCurrentPlaylist.value) return false;

        const selectedIndex = index ?? (playlist.selectedItemId
            ? playlist.items.findIndex((item) => item.id === playlist.selectedItemId) + 1
            : playlist.items.length);
        const nextIndex = Math.max(0, Math.min(selectedIndex, playlist.items.length));
        const newItems = [...playlist.items];
        newItems.splice(nextIndex, 0, makeGapMarkerRecord(normalizedTime));

        let newCurrentPlayingIndex = playlist.currentPlayingIndex;
        if (playlist.id === onAirPlaylistId.value && nextIndex <= newCurrentPlayingIndex && newCurrentPlayingIndex >= 0) {
            newCurrentPlayingIndex += 1;
        }

        updatePlaylistState(playlist.id, {
            items: newItems,
            currentPlayingIndex: newCurrentPlayingIndex
        });
        updateTrigger.value += 1;
        return true;
    };

    const addLiveItem = (name: string, durationSec: number, playlistId = activePlaylistId.value) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;
        const newItem: RundownItem = {
            id: uuidv4(),
            type: 'live',
            path: '',
            displayPath: '',
            shortPath: '',
            filename: name,
            libraryIndicator: 'none',
            duration: durationSec,
            seek: 0,
            length: 0,
            inPoint: 0,
            outPoint: 0,
            plannedDuration: durationSec,
            note: '',
            complianceRating: 'none',
            complianceDescriptors: [],
            complianceText: '',
            hardStartTime: '',
            ingestorStatus: 'idle',
            display_name: name,
            current_path: '',
            virtual_folder: '',
            duration_ms: durationSec * 1000,
            trim_in_ms: 0,
            trim_out_ms: 0
        };
        const newItems = [...playlist.items, newItem];
        triggerNuclearReactivity(playlist.id, newItems);
        updateTrigger.value += 1;
    };

    const removeItem = (id: string) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;
        const index = playlist.items.findIndex((item) => item.id === id);
        if (index === -1) return;
        if (playlist.id === onAirPlaylistId.value && index === playlist.currentPlayingIndex) {
            return;
        }
        const newItems = [...playlist.items];
        newItems.splice(index, 1);
        
        let newSelectedItemId = playlist.selectedItemId;
        if (newSelectedItemId === id) {
            newSelectedItemId = null;
        }
        let newCurrentPlayingIndex = playlist.currentPlayingIndex;
        if (newCurrentPlayingIndex >= newItems.length) {
            newCurrentPlayingIndex = -1;
        } else if (playlist.id === onAirPlaylistId.value && index < playlist.currentPlayingIndex && newCurrentPlayingIndex >= 0) {
            newCurrentPlayingIndex -= 1;
        }
        
        updatePlaylistState(playlist.id, {
            items: newItems,
            selectedItemId: newSelectedItemId,
            currentPlayingIndex: newCurrentPlayingIndex
        });
        updateTrigger.value += 1;
    };

    const reorderItems = (oldIndex: number, newIndex: number) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;
        if (oldIndex === newIndex) return;
        const newItems = [...playlist.items];
        const [moved] = newItems.splice(oldIndex, 1);
        if (moved) newItems.splice(newIndex, 0, moved);

        let newCurrentPlayingIndex = playlist.currentPlayingIndex;
        if (newCurrentPlayingIndex >= 0) {
            if (oldIndex === newCurrentPlayingIndex) {
                newCurrentPlayingIndex = newIndex;
            } else if (oldIndex < newCurrentPlayingIndex && newIndex >= newCurrentPlayingIndex) {
                newCurrentPlayingIndex -= 1;
            } else if (oldIndex > newCurrentPlayingIndex && newIndex <= newCurrentPlayingIndex) {
                newCurrentPlayingIndex += 1;
            }
        }

        playlist.items = newItems;
        playlist.currentPlayingIndex = newCurrentPlayingIndex;
        triggerRef(playlists);
        updateTrigger.value += 1;
    };

    const updateItem = (id: string, updates: Partial<RundownItem>) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;
        const index = playlist.items.findIndex((item) => item.id === id);
        if (index === -1) return;
        const newItems = [...playlist.items];
        const existing = newItems[index]!;

        let trim_in_ms = updates.trim_in_ms !== undefined ? updates.trim_in_ms : (updates.inPoint !== undefined ? updates.inPoint : existing.trim_in_ms);
        let trim_out_ms = (() => {
            const val = updates.trim_out_ms !== undefined 
                ? updates.trim_out_ms 
                : (updates.outPoint !== undefined ? updates.outPoint : existing.trim_out_ms);
            if (val !== undefined && val < 0) {
                console.error("[Invariant Violation] trim_out_ms cannot be negative:", val, updates);
            }
            return val;
        })();

        // Audit F-2: only re-derive the trims when the caller actually asked to
        // change them. `updateItem` is called for unrelated field edits all over
        // the app — `{ ingestorStatus: 'error' }` from the playout service, a
        // note, a compliance rating — and re-running the frame math on every one
        // of those let a corrected trim regress the moment anything touched the
        // row. A row's trims are now only ever rewritten by an explicit trim
        // update or by a resolve/reconcile that carries the server's values.
        const touchesTrim =
            updates.trim_in_ms !== undefined ||
            updates.trim_out_ms !== undefined ||
            updates.inPoint !== undefined ||
            updates.outPoint !== undefined;

        const mezzanine_ok = updates.mezzanine_ok !== undefined ? updates.mezzanine_ok : existing.mezzanine_ok;
        if (touchesTrim && mezzanine_ok) {
            const geo = {
                fps: updates.fps || existing.fps || 25,
                totalFrames: updates.total_frames || existing.total_frames || 0,
                gopFrames: updates.gop_frames || existing.gop_frames || 25,
                keyframeSafeStartMs: updates.keyframe_safe_start_ms || existing.keyframe_safe_start_ms || 0,
                mezzanineOk: true
            };
            if (trim_in_ms !== undefined) {
                trim_in_ms = clampTrimIn(trim_in_ms, geo);
            }
            if (trim_out_ms !== undefined && trim_out_ms > 0) {
                trim_out_ms = clampTrimOut(trim_out_ms, geo);
            }
        }

        const inPoint = trim_in_ms || 0;
        const outPoint = trim_out_ms || 0;

        const newPlannedDuration = (updates.plannedDuration !== undefined)
            ? updates.plannedDuration
            : (outPoint > inPoint
                ? (outPoint - inPoint) / 1000
                : existing.plannedDuration);

        // Preserve original file duration — never fall back to trimmed/planned
        // duration. The trim state lives in inPoint/outPoint/trim_in_ms/trim_out_ms.
        const newDuration = (updates.duration !== undefined)
            ? updates.duration
            : existing.duration;
        const newDurationMs = (updates.duration_ms !== undefined)
            ? updates.duration_ms
            : existing.duration_ms;

        // A status edit is the playout's (or the operator's) verdict: record
        // it so the library reconcile does not undo it (see `playoutHold`).
        let playoutHold = updates.playoutHold !== undefined ? updates.playoutHold : existing.playoutHold;
        if (updates.ingestorStatus !== undefined && updates.playoutHold === undefined) {
            playoutHold = updates.ingestorStatus === 'error' || updates.ingestorStatus === 'missing'
                ? { status: updates.ingestorStatus, at: Date.now() }
                : undefined;
        }

        newItems[index] = { 
            ...existing, 
            ...updates,
            playoutHold,
            display_name: updates.display_name !== undefined ? updates.display_name : (updates.filename !== undefined ? updates.filename : existing.display_name),
            current_path: updates.current_path !== undefined ? updates.current_path : (updates.path !== undefined ? updates.path : existing.current_path),
            duration: newDuration,
            duration_ms: newDurationMs,
            plannedDuration: newPlannedDuration,
            trim_in_ms,
            trim_out_ms,
            inPoint,
            outPoint,
        } as RundownItem;
        // A new playlist object, as every other edit makes: assigning `items`
        // on the shallow ref's raw object left `currentPlaylist` (and so
        // `activeItems`, the row list) on the old rows until something else
        // replaced the playlist.
        updatePlaylistState(playlist.id, { items: newItems });
    };

    /**
     * Re-enable: give a row playout took out of the chain back to the
     * library. Its real state (ready, missing on disk, …) comes from the last
     * library snapshot at once, and the on-air queue is refreshed.
     */
    const releaseHold = (id: string) => {
        const playlist = currentPlaylist.value;
        const item = playlist?.items.find((it) => it.id === id);
        if (!playlist || !item?.playoutHold) return;
        updateItem(id, { ingestorStatus: 'ready', playoutHold: undefined });
        if (lastLibrarySnapshot.length) reconcileWithLibrary(lastLibrarySnapshot);
        syncPlayoutQueue(playlist.id);
    };

    const lastTrimWarning = ref<TrimWarningNotice | null>(null);
    const dismissTrimWarning = () => { lastTrimWarning.value = null; };

    /**
     * Apply a saved asset trim to the rows that play that asset.
     *
     * Rows are matched by identity only (TRIM-CONTRACT-AUDIT C-1). A sub-clip
     * shares its parent's `current_path`, so matching by path rewrote every
     * sub-clip of the file with the parent's window. A `local:` asset has no
     * server identity and is matched by its `local:` id or the row id.
     */
    const updateAssetTrim = (
        identifier: { id?: string; uuid?: string },
        inMs: number,
        outMs: number
    ) => {
        let totalDeltaMs = 0;
        let affectedFilename = '';
        let updatedCount = 0;

        // The rows are not the only copy: the library and the last snapshot,
        // which is replayed at the next advance, hold the old trim too.
        if (isServerIdentity(identifier.uuid)) {
            const uuid = identifier.uuid;
            const savedIn = Math.max(0, Math.round(inMs));
            const savedOut = Math.max(savedIn, Math.round(outMs));
            lastLibrarySnapshot = lastLibrarySnapshot.map((asset) => asset.uuid === uuid
                ? { ...asset, trim_in_ms: savedIn, trim_out_ms: savedOut }
                : asset);
            useMediaLibraryStore().noteSavedTrim(uuid, savedIn, savedOut);
        }

        for (const playlist of playlists.value) {
            const newItems = [...playlist.items];
            let playlistModified = false;

            for (let i = 0; i < newItems.length; i++) {
                const item = newItems[i]!;
                const matchById = identifier.id && item.id === identifier.id;
                const matchByUuid = identifier.uuid && (item.playoutvueId === identifier.uuid || item.id === identifier.uuid);

                if (matchById || matchByUuid) {
                    const totalMs = item.duration_ms || (item.duration ? item.duration * 1000 : 0);
                    const oldInMs = item.trim_in_ms ?? item.inPoint ?? 0;
                    const oldOutMs = item.trim_out_ms ?? (item.outPoint > 0 ? item.outPoint : totalMs);
                    const oldDurationMs = (oldOutMs > oldInMs && oldInMs >= 0) ? (oldOutMs - oldInMs) : totalMs;

                    const newInMs = Math.max(0, Math.round(inMs));
                    const newOutMs = Math.max(newInMs, Math.round(outMs));
                    const newDurationMs = newOutMs - newInMs;

                    const deltaMs = newDurationMs - oldDurationMs;
                    totalDeltaMs += deltaMs;
                    affectedFilename = item.filename || item.display_name || 'Asset';
                    updatedCount++;

                    newItems[i] = {
                        ...item,
                        inPoint: newInMs,
                        outPoint: newOutMs,
                        trim_in_ms: newInMs,
                        trim_out_ms: newOutMs,
                        plannedDuration: newDurationMs / 1000,
                    };
                    playlistModified = true;
                }
            }

            if (playlistModified) {
                playlist.items = newItems;
            }
        }

        if (updatedCount > 0) {
            triggerRef(playlists);
            updateTrigger.value += 1;

            const deltaSeconds = totalDeltaMs / 1000;
            if (Math.abs(deltaSeconds) >= 0.1) {
                lastTrimWarning.value = {
                    filename: affectedFilename,
                    deltaSeconds,
                    updatedCount,
                    timestamp: Date.now()
                };
            }
        }
    };

    const clearRundown = () => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;
        const updates: Partial<RundownPlaylist> = {
            items: [],
            selectedItemId: null
        };
        if (playlist.id === onAirPlaylistId.value) {
            updates.currentPlayingIndex = -1;
            updates.playStartVisibleIndex = -1;
        }
        updatePlaylistState(playlist.id, updates);
        updateTrigger.value += 1;
    };

    const serializeRundown = (name?: string): OptimizedPlaylistFile => {
        const playlistName = name || currentPlaylist.value?.name || 'Rundown';
        const startFromTime = currentPlaylist.value?.startFromTime || '';
        const startFromWeekday = currentPlaylist.value?.startFromWeekday ?? new Date().getDay();
        const items = (currentPlaylist.value?.items || []).map((item): OptimizedPlaylistItem => ({
            t: toCompactType(item.type),
            pid: item.playoutvueId || undefined,
            p: item.path || undefined,
            dp: item.displayPath || undefined,
            s: item.shortPath || undefined,
            f: item.filename || undefined,
            i: item.libraryIndicator !== 'none' ? item.libraryIndicator : undefined,
            d: item.duration > 0 ? item.duration : undefined,
            k: item.seek > 0 ? item.seek : undefined,
            l: item.length > 0 ? item.length : undefined,
            in: item.inPoint > 0 ? item.inPoint : undefined,
            out: item.outPoint > 0 ? item.outPoint : undefined,
            pd: item.plannedDuration > 0 ? item.plannedDuration : undefined,
            dms: item.duration_ms && item.duration_ms > 0 ? item.duration_ms : undefined,
            ti: item.trim_in_ms && item.trim_in_ms > 0 ? item.trim_in_ms : undefined,
            to: item.trim_out_ms && item.trim_out_ms > 0 ? item.trim_out_ms : undefined,
            n: item.note || undefined,
            cr: item.complianceRating !== 'none' ? item.complianceRating : undefined,
            cd: item.complianceDescriptors.length ? item.complianceDescriptors : undefined,
            ct: item.complianceText || undefined,
            hs: item.hardStartTime || undefined,
            igs: item.ingestorStatus !== 'idle' ? item.ingestorStatus : undefined,
            tp: item.tp_flag || undefined,
            cot: item.content_type !== 'none' ? item.content_type : undefined,
            tl: item.timeline || undefined
        }));

        return {
            format: 'playout-list',
            version: 2,
            playlist: {
                name: playlistName,
                created: Date.now(),
                startFromTime: startFromTime || undefined,
                startFromWeekday
            },
            items
        };
    };

    /**
     * TRIM-CONTRACT-AUDIT C-2: `d` is the *trimmed* length, so it is not the
     * file length. Files written since the fix carry `dms`. In an older file
     * an OUT past `d` proves `d` was trimmed; the file is then at least OUT
     * long, which keeps the window valid until the library resolve brings the
     * real length. Otherwise the loader falls back to `d` as before.
     */
    const fileDurationMs = (item: OptimizedPlaylistItem): number | undefined => {
        if (item.dms && item.dms > 0) return item.dms;
        const out = item.to || item.out || 0;
        const trimmedMs = (item.d || 0) * 1000;
        return out > trimmedMs + 500 ? out : undefined;
    };

    const deserializeRundown = (playlistData: AnyPlaylistFile, append = false) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;

        const isOptimized = (playlistData as OptimizedPlaylistFile)?.format === 'playout-list'
            && (playlistData as OptimizedPlaylistFile)?.version === 2;

        const sourceItems: Partial<RundownItem>[] = isOptimized
            ? ((playlistData as OptimizedPlaylistFile).items || []).map((item) => ({
                type: fromCompactType(item.t),
                playoutvueId: item.pid || undefined,
                path: item.p || '',
                displayPath: item.dp || item.p || '',
                shortPath: item.s || '',
                filename: item.f || 'Untitled',
                libraryIndicator: item.i || 'none',
                duration: item.d || 0,
                seek: item.k || 0,
                length: item.l || 0,
                inPoint: item.in || 0,
                outPoint: item.out || 0,
                plannedDuration: item.pd || item.d || 0,
                duration_ms: fileDurationMs(item),
                trim_in_ms: item.ti || undefined,
                trim_out_ms: item.to || undefined,
                note: item.n || '',
                complianceRating: item.cr || 'none',
                complianceDescriptors: item.cd || [],
                complianceText: item.ct || '',
                hardStartTime: item.hs || '',
                ingestorStatus: (item.igs || 'idle') as 'idle' | 'processing' | 'ready' | 'error' | 'missing',
                tp_flag: item.tp || false,
                content_type: item.cot || 'none',
                timeline: item.tl || []
            }))
            : ((playlistData as PlaylistFile).items || []);

        const hydrated = sourceItems.map((item) => hydrateItem(item));

        const payloadName = isOptimized
            ? (playlistData as OptimizedPlaylistFile).playlist?.name
            : (playlistData as PlaylistFile).name;
        const payloadStartFromTime = isOptimized
            ? (playlistData as OptimizedPlaylistFile).playlist?.startFromTime
            : (playlistData as PlaylistFile).startFromTime;
        const payloadStartFromWeekday = isOptimized
            ? (playlistData as OptimizedPlaylistFile).playlist?.startFromWeekday
            : (playlistData as PlaylistFile).startFromWeekday;

        if (append) {
            updatePlaylistState(playlist.id, {
                items: [...playlist.items, ...hydrated]
            });
        } else {
            const updates: Partial<RundownPlaylist> = {
                items: hydrated,
                selectedItemId: null,
                currentPlayingIndex: -1,
                playStartVisibleIndex: -1,
                startFromTime: normalizeTimeString(payloadStartFromTime || ''),
                startFromWeekday: normalizeWeekday(payloadStartFromWeekday ?? playlist.startFromWeekday ?? new Date().getDay())
            };
            if (payloadName) {
                updates.name = payloadName;
            }
            updatePlaylistState(playlist.id, updates);
        }
        updateTrigger.value += 1;

        resolveItemsBatch(playlist.id, hydrated);
    };

    /**
     * TRIM-CONTRACT-AUDIT C-3: a `local:` / `local-subclip:` row has no server
     * identity, so asking the transcoder about it can only fail (the Rust side
     * rejects any id that is not a canonical uuid) and used to mark the row
     * `error`, which a take skips. Such a row is checked on disk instead:
     * present -> `ready`, absent -> `missing`. An unavailable check changes
     * nothing, and an on-air row is never demoted.
     */
    const resolveLocalItems = async (playlistId: string, itemIds: string[]) => {
        const pathOf = (item: RundownItem) => (item.current_path || item.path || '').trim();
        const initial = getPlaylistById(playlistId);
        if (!initial || !itemIds.length) return;
        const paths = new Set<string>();
        for (const item of initial.items) {
            if (!itemIds.includes(item.id)) continue;
            const path = pathOf(item);
            if (path) paths.add(path);
        }
        if (!paths.size) return;

        let existsByPath: Record<string, boolean>;
        try {
            existsByPath = await invoke<Record<string, boolean>>('verify_paths_exist', {
                paths: Array.from(paths)
            });
        } catch (error) {
            console.warn('[Rundown] Local item path check failed', error);
            return;
        }

        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;
        const newItems = [...playlist.items];
        let changed = false;
        for (let idx = 0; idx < newItems.length; idx++) {
            const item = newItems[idx];
            if (!item || !itemIds.includes(item.id)) continue;
            const exists = existsByPath[pathOf(item)];
            if (exists === undefined) continue;
            const onAir = playlist.id === onAirPlaylistId.value
                && (item.id === currentPlayingInstanceId.value || idx === playlist.currentPlayingIndex);
            const status: IngestorStatus = exists ? 'ready' : 'missing';
            if (item.ingestorStatus === status || (!exists && onAir)) continue;
            newItems[idx] = { ...item, ingestorStatus: status };
            changed = true;
        }
        if (changed) {
            updatePlaylistState(playlistId, { items: newItems });
            syncPlayoutQueue(playlistId);
        }
    };

    /**
     * Audit F-3: resolve a set of rundown rows against the transcoder in
     * batches. Replaces the block that used to live inline in
     * `deserializeRundown`, which had three defects:
     *
     *  1. `Map<uuid, itemId>` kept only the *last* row per uuid, so a playlist
     *     with the same ident twice resolved one row and left the other stuck
     *     on `'idle'` forever. Idents and bumpers repeat in every real rundown.
     *     The map is keyed by uuid to a *list* of row ids now.
     *  2. A uuid the server does not know -- trashed, purged, or from a
     *     different registry -- was simply absent from the response and never
     *     touched, so it kept its stale path and its green badge. Every
     *     requested uuid that does not come back is now `'missing'`, which is
     *     what that status exists for.
     *  3. It only looked at rows whose status was `'idle'`, so a persisted
     *     `'ready'` row was skipped -- exactly the rows that go stale.
     */
    const resolveItemsBatch = (playlistId: string, items: RundownItem[]) => {
        const BATCH_SIZE = 100;

        const uuidToItemIds = new Map<string, string[]>();
        const localItemIds: string[] = [];
        for (const item of items) {
            const uuid = (item.playoutvueId || '').trim();
            if (!uuid || item.type === 'gap' || item.type === 'live') continue;
            if (uuid.startsWith('local:') || uuid.startsWith('local-subclip:')) {
                localItemIds.push(item.id);
                continue;
            }
            const bucket = uuidToItemIds.get(uuid);
            if (bucket) bucket.push(item.id);
            else uuidToItemIds.set(uuid, [item.id]);
        }

        if (localItemIds.length) resolveLocalItems(playlistId, localItemIds).catch(() => {});

        const uuids = Array.from(uuidToItemIds.keys());
        if (!uuids.length) return;

        (async () => {
            for (let i = 0; i < uuids.length; i += BATCH_SIZE) {
                const batch = uuids.slice(i, i + BATCH_SIZE);
                let map: Record<string, any>;
                try {
                    map = await Promise.race([
                        invoke<Record<string, any>>('resolve_ingestor_assets_batch', {
                            uuids: batch, apiBaseUrlOverride: null
                        }),
                        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Batch resolution timeout')), 15_000))
                    ]);
                } catch (e) {
                    // A failed batch is an outage, not a deletion. Leave the
                    // rows as they are and let the next library poll reconcile
                    // them (F-0); do not paint them `missing`.
                    try {
                        const ingestor = useIngestorStatusStore();
                        ingestor.logError('ingestor-batch', `Batch resolution failed for chunk ${i}-${i + batch.length}: ${e}`);
                    } catch {}
                    console.warn(`[Ingestor] Batch resolution failed for chunk ${i}-${i + batch.length}`, e);
                    continue;
                }

                const livePlaylist = getPlaylistById(playlistId);
                if (!livePlaylist) continue;
                const newItems = [...livePlaylist.items];
                let changed = false;

                const applyToRows = (uuid: string, mutate: (item: RundownItem) => RundownItem) => {
                    for (const itemId of uuidToItemIds.get(uuid) || []) {
                        const idx = newItems.findIndex((e) => e.id === itemId);
                        if (idx === -1) continue;
                        const existing = newItems[idx];
                        if (!existing) continue;
                        const next = mutate(existing);
                        if (next === existing) continue;
                        newItems[idx] = next;
                        changed = true;
                    }
                };

                for (const uuid of batch) {
                    const asset = map[uuid];
                    if (!asset) {
                        // Requested and not returned: the server does not know
                        // this uuid.
                        applyToRows(uuid, (item) =>
                            item.ingestorStatus === 'missing'
                                ? item
                                : { ...item, ingestorStatus: 'missing' as IngestorStatus });
                        continue;
                    }

                    const fileDurationMs = asset.duration_ms || 0;
                    const trimInMs = Math.max(0, asset.trim_in_ms || 0);
                    const trimOutMs =
                        asset.trim_out_ms && asset.trim_out_ms > trimInMs
                            ? asset.trim_out_ms
                            : fileDurationMs;
                    const effectiveDurationMs =
                        trimOutMs > trimInMs ? trimOutMs - trimInMs : fileDurationMs;
                    const meta = getMetadataFromAssetResponse(asset);

                    applyToRows(uuid, (existing) => ({
                        ...existing,
                        filename: asset.display_name || existing.filename,
                        path: asset.current_path || existing.path,
                        displayPath: asset.current_path || existing.displayPath,
                        duration: effectiveDurationMs / 1000,
                        // The server's trims, verbatim. The client no longer
                        // raises an IN point to keyframe_safe_start_ms (F-2).
                        inPoint: trimInMs,
                        outPoint: trimOutMs,
                        plannedDuration: effectiveDurationMs / 1000,
                        complianceRating: meta.ageRating,
                        tp_flag: meta.tpFlag,
                        content_type: meta.contentType,
                        ingestorStatus: statusFromRegistry(asset.current_path || existing.path, (asset.status || 'ready') as IngestorStatus),
                        display_name: asset.display_name,
                        virtual_folder: asset.virtual_folder,
                        current_path: asset.current_path,
                        duration_ms: fileDurationMs,
                        trim_in_ms: trimInMs,
                        trim_out_ms: trimOutMs,
                        fps: asset.fps || parseFps(asset.r_frame_rate),
                        mezzanine_ok: asset.mezzanine_ok,
                        total_frames: asset.total_frames,
                        gop_frames: asset.gop_frames,
                        keyframe_safe_start_ms: asset.keyframe_safe_start_ms,
                        warnings: asset.warnings,
                    }));
                }

                if (changed) {
                    updatePlaylistState(playlistId, { items: newItems });
                    syncPlayoutQueue(playlistId);
                }
            }
        })();
    };

    const duplicateItem = (id: string) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;
        const index = playlist.items.findIndex((item) => item.id === id);
        if (index === -1) return;
        const duplicate = hydrateItem({ ...playlist.items[index], id: undefined });
        const newItems = [...playlist.items];
        newItems.splice(index + 1, 0, duplicate);

        let newCurrentPlayingIndex = playlist.currentPlayingIndex;
        if (playlist.currentPlayingIndex >= 0 && (index + 1) <= playlist.currentPlayingIndex) {
            newCurrentPlayingIndex += 1;
        }

        updatePlaylistState(playlist.id, {
            items: newItems,
            currentPlayingIndex: newCurrentPlayingIndex
        });
    };

    const createPlaylist = (name?: string) => {
        const playlist = makePlaylistRecord(playlists.value.length + 1, name);
        playlists.value = [...playlists.value, playlist];
        triggerRef(playlists);
        activePlaylistId.value = playlist.id;
        return playlist.id;
    };

    const activatePlaylist = (playlistId: string) => {
        if (!getPlaylistById(playlistId)) return;
        activePlaylistId.value = playlistId;
    };

    const renamePlaylist = (playlistId: string, name: string) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;
        const trimmed = name.trim();
        if (!trimmed) return;
        if (playlist.name !== trimmed) {
            updatePlaylistState(playlistId, { name: trimmed });
        }
    };

    /**
     * Round 3 §5.2: returns the record it removed, so the caller can offer Undo.
     *
     * It used to return a bare `true`, which left the caller holding nothing to
     * put back -- the only way to recover a closed playlist was to build it
     * again by hand. `null` still means "refused": the last playlist and the
     * on-air playlist cannot be closed.
     */
    const closePlaylist = (playlistId: string): { playlist: RundownPlaylist; index: number } | null => {
        if (playlists.value.length <= 1 || playlistId === onAirPlaylistId.value) return null;
        const index = playlists.value.findIndex((playlist) => playlist.id === playlistId);
        if (index === -1) return null;
        const removed = playlists.value[index];
        if (!removed) return null;
        const nextPlaylists = [...playlists.value];
        nextPlaylists.splice(index, 1);
        playlists.value = nextPlaylists;
        triggerRef(playlists);
        if (activePlaylistId.value === playlistId) {
            const nextPlaylist = playlists.value[Math.max(0, index - 1)] || playlists.value[0];
            if (nextPlaylist) {
                activePlaylistId.value = nextPlaylist.id;
            }
        }
        return { playlist: removed, index };
    };

    /**
     * Round 3 §5.2: the other half of Undo.
     *
     * Splices a previously closed record back where it was and activates it, so
     * the tab strip looks exactly as it did before the delete rather than
     * growing a new tab on the end.
     */
    const restorePlaylist = (playlist: RundownPlaylist, index: number) => {
        if (playlists.value.some((existing) => existing.id === playlist.id)) return false;
        const nextPlaylists = [...playlists.value];
        const at = Math.max(0, Math.min(index, nextPlaylists.length));
        nextPlaylists.splice(at, 0, playlist);
        playlists.value = nextPlaylists;
        triggerRef(playlists);
        activePlaylistId.value = playlist.id;
        return true;
    };

    const setPlaylistOnAir = (playlistId: string, startVisibleIndex: number) => {
        if (onAirPlaylistId.value && onAirPlaylistId.value !== playlistId) {
            const previousPlaylist = getPlaylistById(onAirPlaylistId.value);
            if (previousPlaylist) {
                updatePlaylistState(previousPlaylist.id, {
                    currentPlayingIndex: -1,
                    playStartVisibleIndex: -1
                });
            }
        }

        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;
        // Audit F-1: check existence at arm, not at TAKE.
        verifyRundownPaths().catch(() => {});
        onAirPlaylistId.value = playlistId;
        updatePlaylistState(playlist.id, {
            currentPlayingIndex: startVisibleIndex,
            playStartVisibleIndex: startVisibleIndex
        });
        const startItem = playlist.items[startVisibleIndex];
        currentPlayingItemId.value = startItem
            ? (startItem.playoutvueId || startItem.id)
            : null;
        currentPlayingInstanceId.value = startItem
            ? startItem.id
            : null;
    };

    const setOnAirPlayingIndex = (playableIndex: number) => {
        const playlist = onAirPlaylist.value;
        if (!playlist) return;
        updatePlaylistState(playlist.id, {
            currentPlayingIndex: mapPlayableIndexToVisible(playlist.id, playableIndex)
        });
    };

    const currentPlayingItemId = ref<string | null>(null);
    const currentPlayingInstanceId = ref<string | null>(null);

    const setOnAirPlayingItemById = (uuid: string | null) => {
        const playlist = onAirPlaylist.value;
        if (!playlist || uuid == null) {
            currentPlayingItemId.value = null;
            currentPlayingInstanceId.value = null;
            if (playlist) {
                updatePlaylistState(playlist.id, { currentPlayingIndex: -1 });
            }
            return;
        }
        currentPlayingItemId.value = uuid;

        // 1. Try matching the exact playlist item instance ID first
        let visibleIndex = playlist.items.findIndex((item) => item.id === uuid);

        // 2. If not found (meaning uuid is the ingestor asset UUID), search closest instance
        if (visibleIndex === -1) {
            const matches = playlist.items
                .map((item, idx) => ({ item, idx }))
                .filter(({ item }) => item.playoutvueId && item.playoutvueId === uuid);

            if (matches.length > 0) {
                const currentIdx = playlist.currentPlayingIndex;
                let bestMatch: (typeof matches)[0] | null = null;

                if (currentIdx >= 0) {
                    let bestDistance = Infinity;
                    for (const match of matches) {
                        const distance = Math.abs(match.idx - currentIdx);
                        if (distance < bestDistance) {
                            bestDistance = distance;
                            bestMatch = match;
                        }
                    }
                    if (!bestMatch) {
                        bestMatch = matches[0]!;
                    }
                } else {
                    bestMatch = matches[0]!;
                }

                if (bestMatch) {
                    visibleIndex = bestMatch.idx;
                }
            }
        }

        if (visibleIndex !== -1) {
            const foundItem = playlist.items[visibleIndex];
            if (foundItem) {
                currentPlayingInstanceId.value = foundItem.id;
            } else {
                currentPlayingInstanceId.value = null;
            }
        } else {
            currentPlayingInstanceId.value = null;
        }
        updatePlaylistState(playlist.id, { currentPlayingIndex: visibleIndex });
    };

    const clearOnAirState = () => {
        const playlist = onAirPlaylist.value;
        if (playlist) {
            updatePlaylistState(playlist.id, {
                currentPlayingIndex: -1,
                playStartVisibleIndex: -1
            });
        }
        onAirPlaylistId.value = null;
        currentPlayingItemId.value = null;
        currentPlayingInstanceId.value = null;
    };

    /**
     * Audit F-0 — the reported "after a restart, rows that played before fail"
     * bug.
     *
     * The rundown is persisted as whole `RundownItem` objects: path, trims,
     * `ingestorStatus: 'ready'` and all. Nothing ever re-checked them against
     * the transcoder after a relaunch, so a row played if and only if the
     * absolute path it happened to be saved with still existed. Re-adding the
     * same clip from the library worked because that path copies the library's
     * *current* `current_path`.
     *
     * The library is already a full, 30-second-fresh copy of the registry, so
     * reconciling against it costs no extra network call. For every row that
     * carries a server identity, across every playlist:
     *
     *  - asset absent from the library  -> `ingestorStatus: 'missing'`, row kept
     *    (the operator needs to see what is gone, not lose it);
     *  - asset present -> adopt the server's `current_path`, display name,
     *    duration and trims verbatim. No clamping happens here (F-2).
     *
     * The row that is on air is never re-pathed under the producer; it is
     * recorded in `deferredReconcileItemIds` and reconciled at the next advance.
     */
    const deferredReconcileItemIds = ref<Set<string>>(new Set());
    let lastLibrarySnapshot: ReconcileAsset[] = [];

    /** A rundown row carries a server identity we can reconcile against. */
    const isServerIdentity = (id: string | undefined): id is string =>
        !!id && !id.startsWith('local:') && !id.startsWith('local-subclip:');

    /**
     * Fold one library asset into one rundown row. Returns the original object
     * when nothing changed, so the caller can avoid a pointless re-render and
     * a pointless queue sync.
     */
    const applyLibraryAssetToItem = (item: RundownItem, asset: ReconcileAsset): RundownItem => {
        const fileDurationMs = asset.duration_ms || item.duration_ms || 0;
        const trimInMs = Math.max(0, asset.trim_in_ms || 0);
        const trimOutMs =
            asset.trim_out_ms && asset.trim_out_ms > trimInMs ? asset.trim_out_ms : fileDurationMs;
        const effectiveMs = trimOutMs > trimInMs ? trimOutMs - trimInMs : fileDurationMs;
        const path = asset.current_path || item.path;
        // The disk check outranks the registry: a file this machine cannot
        // open is missing, whatever the transcoder says about it.
        // A row playout took out of the chain keeps that status while it is
        // the same file; a re-publish under a new path releases it.
        const held = item.playoutHold && path === item.path ? item.playoutHold : undefined;
        const status = held ? held.status : statusFromRegistry(path, (asset.status || 'ready') as IngestorStatus);
        const displayName = asset.display_name || item.display_name;

        const unchanged =
            item.path === path &&
            item.current_path === path &&
            item.ingestorStatus === status &&
            item.playoutHold === held &&
            item.duration_ms === fileDurationMs &&
            item.trim_in_ms === trimInMs &&
            item.trim_out_ms === trimOutMs &&
            item.display_name === displayName &&
            item.mezzanine_ok === asset.mezzanine_ok &&
            item.keyframe_safe_start_ms === asset.keyframe_safe_start_ms;

        if (unchanged) return item;

        const fps =
            asset.fps ||
            (asset.fpsNum && asset.fpsDen ? asset.fpsNum / asset.fpsDen : undefined) ||
            item.fps;

        return {
            ...item,
            filename: asset.display_name || item.filename,
            display_name: displayName,
            path,
            displayPath: path,
            current_path: path,
            virtual_folder: asset.virtual_folder ?? item.virtual_folder,
            duration: effectiveMs / 1000,
            duration_ms: fileDurationMs,
            // Verbatim from the server -- the client does not raise an IN point
            // and does not re-snap an OUT point (audit F-2 / F-8).
            inPoint: trimInMs,
            outPoint: trimOutMs,
            trim_in_ms: trimInMs,
            trim_out_ms: trimOutMs,
            plannedDuration: effectiveMs / 1000,
            ingestorStatus: status,
            playoutHold: held,
            mezzanine_ok: asset.mezzanine_ok,
            fps,
            fps_num: asset.fpsNum ?? item.fps_num,
            fps_den: asset.fpsDen ?? item.fps_den,
            total_frames: asset.total_frames ?? item.total_frames,
            gop_frames: asset.gop_frames ?? item.gop_frames,
            keyframe_safe_start_ms: asset.keyframe_safe_start_ms,
            warnings: asset.warnings ?? item.warnings,
        };
    };

    const reconcileWithLibrary = (assets: ReconcileAsset[]) => {
        // An empty snapshot means "the library has not loaded / the poll
        // failed", never "every asset was deleted". Marking a whole rundown
        // missing on a transient outage would be worse than the bug.
        if (!assets.length) return 0;
        lastLibrarySnapshot = assets;

        const byUuid = new Map<string, ReconcileAsset>();
        for (const asset of assets) {
            if (asset && asset.uuid) byUuid.set(asset.uuid, asset);
        }

        const onAirId = onAirPlaylistId.value;
        const onAirInstanceId = currentPlayingInstanceId.value;
        const stillDeferred = new Set<string>();
        let changedCount = 0;

        for (const playlist of playlists.value) {
            const newItems = [...playlist.items];
            let playlistChanged = false;

            for (let idx = 0; idx < newItems.length; idx++) {
                const item = newItems[idx];
                if (!item || item.type === 'gap' || item.type === 'live') continue;

                const uuid = (item.playoutvueId || '').trim();
                if (!isServerIdentity(uuid)) continue;

                const asset = byUuid.get(uuid);
                const next = asset
                    ? applyLibraryAssetToItem(item, asset)
                    : (item.ingestorStatus === 'missing'
                        ? item
                        : { ...item, ingestorStatus: 'missing' as IngestorStatus });

                if (next === item) continue;

                const isOnAirRow =
                    playlist.id === onAirId &&
                    (item.id === onAirInstanceId || idx === playlist.currentPlayingIndex);

                if (isOnAirRow) {
                    // Never move the path out from under the live producer.
                    stillDeferred.add(item.id);
                    continue;
                }

                newItems[idx] = next;
                playlistChanged = true;
                changedCount += 1;
            }

            if (playlistChanged) {
                updatePlaylistState(playlist.id, { items: newItems });
                syncPlayoutQueue(playlist.id);
            }
        }

        // A new Set every poll would notify every reader for nothing.
        const previousDeferred = deferredReconcileItemIds.value;
        if (previousDeferred.size !== stillDeferred.size || [...stillDeferred].some((id) => !previousDeferred.has(id))) {
            deferredReconcileItemIds.value = stillDeferred;
        }

        // Audit F-1: the registry can say `ready` about a file that is no
        // longer on disk. Confirm existence out of band after every reconcile.
        verifyRundownPaths().catch(() => {});

        return changedCount;
    };

    /**
     * Audit F-1: verify that every path the rundown points at still exists,
     * and mark the rows whose file is gone `missing`.
     *
     * A row used to be found broken only at TAKE -- on air, one clip too late.
     * The check is keyed on `current_path`, so a virtual sub-clip (which shares
     * its parent's file) goes offline with its parent, and one `stat` covers
     * every row that references the same file.
     *
     * A row that is on air is never demoted: the producer is playing it, so
     * whatever a `stat` says, it is not missing in any useful sense.
     */
    let verifyPathsInFlight = false;
    const verifyRundownPaths = async () => {
        if (verifyPathsInFlight) return 0;

        const paths = new Set<string>();
        for (const playlist of playlists.value) {
            for (const item of playlist.items) {
                if (item.type === 'gap' || item.type === 'live') continue;
                const path = (item.current_path || item.path || '').trim();
                if (path && !path.startsWith('http')) paths.add(path);
            }
        }
        if (!paths.size) return 0;

        verifyPathsInFlight = true;
        let existsByPath: Record<string, boolean>;
        try {
            existsByPath = await invoke<Record<string, boolean>>('verify_paths_exist', {
                paths: Array.from(paths)
            });
        } catch (error) {
            // An unavailable check is not evidence of a missing file.
            console.warn('[Rundown] Path existence check failed', error);
            return 0;
        } finally {
            verifyPathsInFlight = false;
        }

        // Every rundown path was checked, so this result replaces the last.
        const previouslyMissing = missingOnDisk;
        missingOnDisk = new Set(Object.keys(existsByPath).filter((path) => existsByPath[path] === false));
        const recovered = [...previouslyMissing].some((path) => !missingOnDisk.has(path));

        const onAirId = onAirPlaylistId.value;
        const onAirInstanceId = currentPlayingInstanceId.value;
        let changed = 0;

        for (const playlist of playlists.value) {
            const newItems = [...playlist.items];
            let playlistChanged = false;

            for (let idx = 0; idx < newItems.length; idx++) {
                const item = newItems[idx];
                if (!item || item.type === 'gap' || item.type === 'live') continue;
                const path = (item.current_path || item.path || '').trim();
                if (!path || existsByPath[path] !== false) continue;
                if (item.ingestorStatus === 'missing') continue;
                if (playlist.id === onAirId && (item.id === onAirInstanceId || idx === playlist.currentPlayingIndex)) continue;

                newItems[idx] = { ...item, ingestorStatus: 'missing' as IngestorStatus };
                playlistChanged = true;
                changed += 1;
            }

            if (playlistChanged) {
                updatePlaylistState(playlist.id, { items: newItems });
            }
        }

        // A file that is back should not wait for the next poll to go green.
        if (recovered && lastLibrarySnapshot.length) reconcileWithLibrary(lastLibrarySnapshot);

        return changed;
    };

    /**
     * Audit F-0: run once after the Pinia restore, so the first frame the
     * operator sees is honest rather than a wall of green badges copied out of
     * localStorage. The 30-second library poll reconciles from then on; this
     * just stops the window between launch and the first poll from lying.
     *
     * It resolves against the transcoder directly (rather than waiting for the
     * library) because the library fetch and this run in parallel, and a row
     * the registry does not know must go `missing` before anyone can take it.
     */
    const reconcileAfterRestore = () => {
        for (const playlist of playlists.value) {
            if (!playlist.items.length) continue;
            resolveItemsBatch(playlist.id, playlist.items);
        }
        verifyRundownPaths().catch(() => {});
    };

    /**
     * Re-run the reconcile for rows that were skipped because they were on air,
     * using the last library snapshot. Fired when the on-air row changes.
     */
    const flushDeferredReconcile = () => {
        if (!deferredReconcileItemIds.value.size || !lastLibrarySnapshot.length) return 0;
        return reconcileWithLibrary(lastLibrarySnapshot);
    };

    watch(currentPlayingInstanceId, () => {
        flushDeferredReconcile();
    });

    /**
     * Resolve one row against the transcoder.
     *
     * The row is found again by id after the await and written through the
     * live playlist (TRIM-CONTRACT-AUDIT C-6). Holding the index, or the
     * playlist object, across the await wrote the asset onto whichever row had
     * moved into that slot after a reorder, and wrote back a stale item list
     * that dropped rows added in the meantime.
     */
    const resolveAssetFromApi = async (itemId: string, playlistId = activePlaylistId.value) => {
        const playlist = getPlaylistById(playlistId);
        if (!playlist) return;

        const item = playlist.items.find((e) => e.id === itemId);
        if (!item || !item.playoutvueId || item.type === 'gap') return;
        if (!isServerIdentity(item.playoutvueId)) {
            await resolveLocalItems(playlist.id, [item.id]);
            return;
        }
        const uuid = item.playoutvueId;

        /** Apply `mutate` to the row as it is now; false when it is gone. */
        const writeLive = (mutate: (existing: RundownItem) => RundownItem) => {
            const live = getPlaylistById(playlist.id);
            if (!live) return false;
            const idx = live.items.findIndex((e) => e.id === itemId);
            const existing = idx === -1 ? undefined : live.items[idx];
            // Same row id, but re-pointed at another asset meanwhile.
            if (!existing || existing.playoutvueId !== uuid) return false;
            const newItems = [...live.items];
            newItems[idx] = mutate(existing);
            updatePlaylistState(live.id, { items: newItems });
            return true;
        };

        writeLive((existing) => ({ ...existing, ingestorStatus: 'processing' as IngestorStatus }));

        try {
            const response = await invoke<any>('resolve_ingestor_asset', {
                uuid,
                apiBaseUrlOverride: null
            });

            // Data-driven trim resolution — no name-based heuristics.
            // trim_in_ms / trim_out_ms are absolute positions on the source
            // timeline. duration_ms is the physical file's total duration.
            // effectiveDurationMs = trim_out_ms - trim_in_ms is the playable
            // range after trimming.
            const fileDurationMs = response.duration_ms || 0;
            const trimInMs = Math.max(0, response.trim_in_ms || 0);
            const rawTrimOutMs = response.trim_out_ms;
            const trimOutMs =
                rawTrimOutMs && rawTrimOutMs > trimInMs
                    ? rawTrimOutMs
                    : fileDurationMs;
            const effectiveDurationMs =
                trimOutMs > trimInMs
                    ? trimOutMs - trimInMs
                    : fileDurationMs;

            // Diagnostic: log the raw ingestor response so mismatches between
            // the trim panel and the stored metadata are visible.
            if (rawTrimOutMs !== trimOutMs || trimInMs > 0) {
                console.info('[resolveAsset]', {
                    id: item.playoutvueId,
                    filename: response.display_name || item.filename,
                    raw_duration_ms: fileDurationMs,
                    raw_trim_in: response.trim_in_ms,
                    raw_trim_out: rawTrimOutMs,
                    effective_trim_in_ms: trimInMs,
                    effective_trim_out_ms: trimOutMs,
                    effective_duration_ms: effectiveDurationMs,
                    effective_duration_sec: (effectiveDurationMs / 1000).toFixed(1),
                });
            }

            const meta = getMetadataFromAssetResponse(response);
            const updates: any = {
                filename: response.display_name || item.filename,
                path: response.current_path || item.path,
                displayPath: response.current_path || item.displayPath,
                duration: effectiveDurationMs / 1000,
                inPoint: trimInMs,
                outPoint: trimOutMs,
                plannedDuration: effectiveDurationMs / 1000,
                complianceRating: meta.ageRating,
                tp_flag: meta.tpFlag,
                content_type: meta.contentType,
                ingestorStatus: statusFromRegistry(response.current_path || item.path, response.status as IngestorStatus),
                display_name: response.display_name,
                virtual_folder: response.virtual_folder,
                current_path: response.current_path,
                duration_ms: fileDurationMs,
                trim_in_ms: trimInMs,
                trim_out_ms: trimOutMs,
                fps: response.fps || parseFps(response.r_frame_rate),
                mezzanine_ok: response.mezzanine_ok,
                total_frames: response.total_frames,
                gop_frames: response.gop_frames,
                keyframe_safe_start_ms: response.keyframe_safe_start_ms,
                warnings: response.warnings,
            };

            if (writeLive((existing) => ({ ...existing, ...updates } as RundownItem))) {
                syncPlayoutQueue(playlist.id);
            }
        } catch (error) {
            try {
                const ingestor = useIngestorStatusStore();
                ingestor.logError('ingestor-resolve', `Failed to resolve asset ${uuid}: ${error}`);
            } catch {}
            writeLive((existing) => ({ ...existing, ingestorStatus: 'error' as IngestorStatus }));
            console.error('[Ingestor] Failed to resolve asset', uuid, error);
        }
    };

    const clockMs = ref(Date.now());
    let clockInterval: ReturnType<typeof setInterval> | null = null;
    if (typeof window !== 'undefined') {
        clockInterval = setInterval(() => {
            clockMs.value = Date.now();
        }, onAirPlaylistId.value ? 1000 : 5000);
    }

    watch(onAirPlaylistId, (newId) => {
        if (typeof window === 'undefined') return;
        if (clockInterval) {
            clearInterval(clockInterval);
        }
        clockInterval = setInterval(() => {
            clockMs.value = Date.now();
        }, newId ? 1000 : 5000);
        });

    const getItemDurationMs = (item: RundownItem): number => {
        if (item.type === 'gap') return 0;
        if (item.type === 'live') return (item.plannedDuration || item.duration || 0) * 1000;
        const totalMs = item.duration_ms || (item.duration ? item.duration * 1000 : 0);
        const inMs = item.trim_in_ms ?? item.inPoint ?? 0;
        const outMs = item.trim_out_ms ?? (item.outPoint > 0 ? item.outPoint : totalMs);
        if (outMs > inMs && inMs >= 0) return outMs - inMs;
        return totalMs;
    };

    // PERF-PLAN PR B: narrow inputs for the ETAs. A selection change replaces
    // the playlist object but none of these, so arrow keys no longer
    // reformat every row's ETA.
    const hasCurrentPlaylist = computed(() => !!currentPlaylist.value);
    const etaStartFromTime = computed(() => currentPlaylist.value?.startFromTime);
    const etaStartFromWeekday = computed(() => currentPlaylist.value?.startFromWeekday);

    const activeItemsETAs = computed(() => {
        if (!hasCurrentPlaylist.value) return [];
        const items = activeItems.value;
        const startFromTime = etaStartFromTime.value;

        const playingCurrentPlaylist = isCurrentPlaylistOnAir.value && currentPlayingIndex.value >= 0;
        // Read the wall clock only when the anchor uses it: a playing
        // playlist anchored to its start does not change every second.
        const wallClock = () => clockMs.value;

        const anchorEpoch = playingCurrentPlaylist
            ? (playStartTime.value || wallClock())
            : (startFromTime
                ? applyWeekdayAnchor(parseClockAnchor(startFromTime, wallClock()), etaStartFromWeekday.value!)
                : wallClock());

        let accumulatedTime = anchorEpoch;

        return items.map((item, index) => {
            if (item.type === 'gap') {
                const gapLabel = item.hardStartTime || item.filename.replace(/^Start @\s*/, '');
                if (!playingCurrentPlaylist && gapLabel) {
                    accumulatedTime = parseClockAnchor(gapLabel, accumulatedTime);
                }
                return {
                    epochMs: accumulatedTime,
                    formatted: formatClockTime(accumulatedTime),
                    kind: 'gap',
                    label: gapLabel || 'Gap line',
                    dayLabel: weekdayLabel(accumulatedTime)
                };
            }

            if (playingCurrentPlaylist && index < currentPlayingIndex.value) {
                const itemStart = accumulatedTime;
                accumulatedTime += getItemDurationMs(item);
                return {
                    epochMs: itemStart,
                    formatted: formatClockTime(itemStart),
                    kind: 'done',
                    label: 'PLAYED',
                    dayLabel: weekdayLabel(itemStart)
                };
            }
            if (playingCurrentPlaylist && index === currentPlayingIndex.value) {
                const nextStart = accumulatedTime;
                accumulatedTime += getItemDurationMs(item);
                return {
                    epochMs: nextStart,
                    formatted: formatClockTime(nextStart),
                    kind: 'now',
                    label: 'ON AIR',
                    dayLabel: weekdayLabel(nextStart)
                };
            }

            const itemStart = accumulatedTime;
            accumulatedTime += getItemDurationMs(item);
            return {
                epochMs: itemStart,
                formatted: formatClockTime(itemStart),
                kind: 'time',
                label: '',
                dayLabel: weekdayLabel(itemStart)
            };
        });
    });

    const nowDisplayTime = computed(() => formatClockTime(clockMs.value));
    const nowDisplayDay = computed(() => weekdayLabel(clockMs.value));

    const updateItemMetadata = async (
        itemId: string,
        playoutvueId: string | undefined,
        updates: {
            complianceRating?: ComplianceRating;
            complianceDescriptors?: ContentDescriptorId[];
            complianceText?: string;
            tp_flag?: boolean;
            content_type?: ContentType;
            timeline?: Array<{ start: number; end: number; text: string }>;
        }
    ) => {
        const playlist = currentPlaylist.value;
        if (!playlist) return;

        const idx = playlist.items.findIndex((item) => item.id === itemId);
        if (idx === -1) return;

        const item = playlist.items[idx]!;
        const age = updates.complianceRating !== undefined ? updates.complianceRating : (item.complianceRating || 'none');
        const tp = updates.tp_flag !== undefined ? updates.tp_flag : (item.tp_flag || false);
        const content = updates.content_type !== undefined ? updates.content_type : (item.content_type || 'none');
        // Content type absorbed the old commercial tag; keep that legacy field
        // in step so a playlist saved now still marks its ads in older builds.
        const indicatorFor = (row: RundownItem) =>
            updates.content_type !== undefined ? legacyIndicatorFor(content) : row.libraryIndicator;
        const timeline = updates.timeline !== undefined
            ? updates.timeline
            : (updates.complianceText ? [{ start: 0, end: 30000, text: updates.complianceText }] : (item.timeline || []));
        const descriptors = updates.complianceDescriptors !== undefined
            ? updates.complianceDescriptors
            : (item.complianceDescriptors || []);
        const text = updates.complianceText !== undefined
            ? updates.complianceText
            : (item.complianceText || timeline[0]?.text || '');

        // Serialize
        const serialized = serializeBroadcastRating({
            ageRating: age,
            tpFlag: tp,
            contentType: content,
            timeline: timeline
        });

        // Update local item immediately
        playlist.items[idx] = {
            ...item,
            libraryIndicator: indicatorFor(item),
            complianceRating: age,
            complianceDescriptors: descriptors,
            complianceText: text,
            tp_flag: tp,
            content_type: content,
            timeline: timeline
        };
        triggerRef(playlists);

        // Sync other items in rundown with same playoutvueId
        const dbUuid = playoutvueId || item.playoutvueId;
        if (dbUuid) {
            playlist.items.forEach((e, i) => {
                if (e.playoutvueId === dbUuid && e.id !== itemId) {
                    playlist.items[i] = {
                        ...e,
                        libraryIndicator: indicatorFor(e),
                        complianceRating: age,
                        complianceDescriptors: descriptors,
                        complianceText: text,
                        tp_flag: tp,
                        content_type: content,
                        timeline: timeline
                    };
                }
            });
            triggerRef(playlists);

            const mediaLibrary = useMediaLibraryStore();
            mediaLibrary.updateAsset(dbUuid, { rating: serialized, tp: tp ? 'TP' : 'None' });
        }

        // Backend persistence
        if (dbUuid && !dbUuid.startsWith('local:')) {
            try {
                await invoke('update_ingestor_rating', {
                    uuid: dbUuid,
                    rating: serialized,
                    apiBaseUrlOverride: null
                });
                if (updates.tp_flag !== undefined) {
                    await invoke('update_ingestor_tp', {
                        uuid: dbUuid,
                        tp: tp ? 'TP' : 'None',
                        apiBaseUrlOverride: null
                    });
                }
            } catch (error) {
                console.error('[Store] Failed to update backend rating:', error);
            }
        }
    };

    const canUndo = computed(() => undoStack.value.length > 0);
    const canRedo = computed(() => redoStack.value.length > 0);

    const saveUndoSnapshot = () => {
        if (undoStack.value.length >= 100) undoStack.value.shift();
        undoStack.value.push(JSON.parse(JSON.stringify(activeItems.value)));
    };

    const undo = () => {
        if (undoStack.value.length === 0) return;
        const snapshot = undoStack.value.pop()!;
        redoStack.value.push(JSON.parse(JSON.stringify(activeItems.value)));
        activeItems.value = snapshot;
    };

    const redo = () => {
        if (redoStack.value.length === 0) return;
        const snapshot = redoStack.value.pop()!;
        undoStack.value.push(JSON.parse(JSON.stringify(activeItems.value)));
        activeItems.value = snapshot;
    };

    const clearSelection = () => {
        selectedItemId.value = null;
        selectedItemIds.value = [];
        selectionAnchorId.value = null;
    };

    const selectItem = (id: string | null, options?: { multi?: boolean; range?: boolean }) => {
        if (!id) {
            clearSelection();
            return;
        }

        if (options?.multi) {
            const set = new Set(selectedItemIds.value);
            if (set.has(id)) {
                set.delete(id);
            } else {
                set.add(id);
            }
            selectedItemIds.value = Array.from(set);
            selectedItemId.value = id;
            selectionAnchorId.value = id;
        } else if (options?.range && activeItems.value.length > 0) {
            const anchorId = selectionAnchorId.value || selectedItemId.value || id;
            if (!selectionAnchorId.value) {
                selectionAnchorId.value = anchorId;
            }
            const idx1 = indexOfActiveItem(anchorId);
            const idx2 = indexOfActiveItem(id);
            if (idx1 >= 0 && idx2 >= 0) {
                const start = Math.min(idx1, idx2);
                const end = Math.max(idx1, idx2);
                const rangeIds = activeItems.value.slice(start, end + 1).map(i => i.id);
                selectedItemIds.value = rangeIds;
                selectedItemId.value = id;
            } else {
                selectedItemId.value = id;
                selectedItemIds.value = [id];
                selectionAnchorId.value = id;
            }
        } else {
            selectedItemId.value = id;
            selectedItemIds.value = [id];
            selectionAnchorId.value = id;
        }
    };

    const moveSelectionDelta = (delta: number) => {
        const items = activeItems.value;
        if (!items.length) return;
        const cur = indexOfActiveItem(selectedItemId.value);
        let next: number;
        if (cur === -1) {
            next = delta > 0 ? 0 : items.length - 1;
        } else {
            next = Math.max(0, Math.min(items.length - 1, cur + delta));
        }
        if (items[next]) {
            selectItem(items[next]!.id);
        }
    };

    const moveSelectionPage = (direction: -1 | 1) => {
        moveSelectionDelta(direction * 10);
    };

    const extendSelectionDelta = (delta: number) => {
        const items = activeItems.value;
        if (!items.length) return;
        const cur = indexOfActiveItem(selectedItemId.value);
        if (cur === -1) {
            if (items[0]) selectItem(items[0].id);
            return;
        }
        const next = Math.max(0, Math.min(items.length - 1, cur + delta));
        if (items[next]) {
            selectItem(items[next]!.id, { range: true });
        }
    };

    const moveSelectedItemsDelta = (delta: number) => {
        const items = activeItems.value;
        if (!items.length) return;
        const ids = selectedItemIds.value.length > 0 ? selectedItemIds.value : (selectedItemId.value ? [selectedItemId.value] : []);
        if (!ids.length) return;

        const indices = ids.map(id => indexOfActiveItem(id)).filter(idx => idx >= 0).sort((a, b) => a - b);
        if (!indices.length) return;

        if (delta < 0 && indices[0]! <= 0) return;
        if (delta > 0 && indices[indices.length - 1]! >= items.length - 1) return;

        saveUndoSnapshot();
        redoStack.value = [];

        const newItems = [...items];
        if (delta < 0) {
            for (const idx of indices) {
                const item = newItems[idx]!;
                newItems.splice(idx, 1);
                newItems.splice(idx - 1, 0, item);
            }
        } else {
            for (let i = indices.length - 1; i >= 0; i--) {
                const idx = indices[i]!;
                const item = newItems[idx]!;
                newItems.splice(idx, 1);
                newItems.splice(idx + 1, 0, item);
            }
        }

        let newCurrentPlayingIndex = currentPlayingIndex.value;
        if (currentPlayingIndex.value >= 0 && items[currentPlayingIndex.value]) {
            const playingId = items[currentPlayingIndex.value]!.id;
            const foundIdx = newItems.findIndex(i => i.id === playingId);
            if (foundIdx !== -1) {
                newCurrentPlayingIndex = foundIdx;
            }
        }

        if (currentPlaylist.value) {
            updatePlaylistState(currentPlaylist.value.id, {
                items: newItems,
                currentPlayingIndex: newCurrentPlayingIndex
            });
        }
    };

    const insertLibraryItems = (params: {
        items: RundownDraft[];
        target: InsertionTarget;
        activePlaylistId?: string;
    }): string[] => {
        saveUndoSnapshot();
        redoStack.value = [];

        const playlistId = params.activePlaylistId || currentPlaylist.value?.id;
        const targetPlaylist = getPlaylistById(playlistId) || currentPlaylist.value;
        if (!targetPlaylist) return [];

        const currentList = [...targetPlaylist.items];
        let insertIndex = currentList.length;

        if (params.target.kind === 'before') {
            const targetId = params.target.targetItemId;
            const idx = currentList.findIndex(i => i.id === targetId);
            if (idx >= 0) insertIndex = idx;
        } else if (params.target.kind === 'after') {
            const targetId = params.target.targetItemId;
            const idx = currentList.findIndex(i => i.id === targetId);
            if (idx >= 0) insertIndex = idx + 1;
        }

        const createdItems = params.items.map(draft => makeItem(draft));
        const createdIds = createdItems.map(i => i.id);

        let newCurrentPlayingIndex = targetPlaylist.currentPlayingIndex;
        if (targetPlaylist.currentPlayingIndex >= 0 && insertIndex <= targetPlaylist.currentPlayingIndex) {
            newCurrentPlayingIndex += createdItems.length;
        }

        currentList.splice(insertIndex, 0, ...createdItems);
        updatePlaylistState(targetPlaylist.id, {
            items: currentList,
            currentPlayingIndex: newCurrentPlayingIndex
        });

        if (createdIds.length > 0) {
            selectItem(createdIds[0]!);
            selectedItemIds.value = createdIds;
        }

        return createdIds;
    };

    const moveRundownItems = (params: {
        itemIds: string[];
        target: InsertionTarget;
        activePlaylistId?: string;
    }): MoveResult => {
        const playlistId = params.activePlaylistId || currentPlaylist.value?.id;
        const targetPlaylist = getPlaylistById(playlistId) || currentPlaylist.value;
        if (!targetPlaylist || !params.itemIds.length) {
            return { changed: false, movedItemIds: [], target: params.target, newItems: targetPlaylist?.items || [] };
        }

        const result = calculateMove(targetPlaylist.items, params.itemIds, params.target);
        if (!result.changed) {
            return result;
        }

        saveUndoSnapshot();
        redoStack.value = [];

        let newCurrentPlayingIndex = targetPlaylist.currentPlayingIndex;
        if (targetPlaylist.currentPlayingIndex >= 0 && targetPlaylist.items[targetPlaylist.currentPlayingIndex]) {
            const playingId = targetPlaylist.items[targetPlaylist.currentPlayingIndex]!.id;
            const foundIdx = result.newItems.findIndex(i => i.id === playingId);
            if (foundIdx !== -1) {
                newCurrentPlayingIndex = foundIdx;
            }
        }

        updatePlaylistState(targetPlaylist.id, {
            items: result.newItems,
            currentPlayingIndex: newCurrentPlayingIndex
        });

        if (result.movedItemIds.length > 0) {
            selectItem(result.movedItemIds[0]!);
            selectedItemIds.value = result.movedItemIds;
        }

        return result;
    };

    const removeItems = (ids: string[]) => {
        if (!ids.length) return;
        saveUndoSnapshot();
        redoStack.value = [];

        const items = [...activeItems.value];
        const protectedIdx = isCurrentPlaylistOnAir.value ? currentPlayingIndex.value : -1;
        const protectedId = protectedIdx >= 0 ? items[protectedIdx]?.id : null;

        const toRemove = ids.filter(id => id !== protectedId);
        if (!toRemove.length) return;

        const removeSet = new Set(toRemove);
        const updated = items.filter(i => !removeSet.has(i.id));

        let newCurrentPlayingIndex = currentPlayingIndex.value;
        if (protectedId) {
            newCurrentPlayingIndex = updated.findIndex(i => i.id === protectedId);
        } else if (newCurrentPlayingIndex >= updated.length) {
            newCurrentPlayingIndex = -1;
        }

        if (currentPlaylist.value) {
            updatePlaylistState(currentPlaylist.value.id, {
                items: updated,
                currentPlayingIndex: newCurrentPlayingIndex
            });
        }
        clearSelection();
    };

    const copySelectionToClipboard = () => {
        const ids = selectedItemIds.value.length > 0 ? selectedItemIds.value : (selectedItemId.value ? [selectedItemId.value] : []);
        if (!ids.length) return;

        const items = activeItems.value.filter(i => ids.includes(i.id));
        clipboardItems.value = JSON.parse(JSON.stringify(items));
    };

    const cutSelectionToClipboard = () => {
        copySelectionToClipboard();
        const ids = selectedItemIds.value.length > 0 ? selectedItemIds.value : (selectedItemId.value ? [selectedItemId.value] : []);
        removeItems(ids);
    };

    const canPasteClipboard = () => clipboardItems.value.length > 0;

    const pasteClipboardAfterSelection = () => {
        if (!clipboardItems.value.length) return;

        const newDrafts: RundownDraft[] = clipboardItems.value.map(item => ({
            ...item,
            filename: `${item.filename} (Copy)`
        }));

        const target: InsertionTarget = selectedItemId.value
            ? { kind: 'after', targetItemId: selectedItemId.value }
            : { kind: 'append' };

        insertLibraryItems({ items: newDrafts, target });
    };

    const playFromIndex = async (index: number) => {
        const payload = buildPlaybackPayload(index);
        if (!payload) return;

        const { getActivePlayoutService, isPlayoutPlaying } = await import('../services/playout');
        const service = getActivePlayoutService();
        try {
            if (isPlayoutPlaying.value && onAirPlaylistId.value && onAirPlaylistId.value !== payload.playlistId) {
                await service.stop();
                clearOnAirState();
            }

            setPlaylistOnAir(payload.playlistId, payload.startVisibleIndex);
            selectedItemId.value = activeItems.value[payload.startVisibleIndex]?.id || null;
            await service.play(payload.items as any, payload.startIndex);
        } catch (error) {
            clearOnAirState();
            console.error('[Playback] Failed to start playlist', error);
        }
    };

    const triggerPlaylistsUpdate = () => {
        triggerRef(playlists);
    };

    return {
        triggerPlaylistsUpdate,
        playlists,
        activePlaylistId,
        onAirPlaylistId,
        currentPlaylist,
        onAirPlaylist,
        currentPlaylistName,
        currentPlaylistStartFrom,
        currentPlaylistStartWeekday,
        isCurrentPlaylistOnAir,
        canScheduleCurrentPlaylist,
        activeItems,
        selectedItemId,
        selectedItemIds,
        selectedItem,
        totalDuration,
        currentPlayingIndex,
        isGapItem,
        getPlayableItems,
        syncPlayoutQueue,
        normalizeVisibleStartIndex,
        resolvePlayableStartIndex,
        buildPlaybackPayload,
        createPlaylist,
        activatePlaylist,
        renamePlaylist,
        closePlaylist,
        restorePlaylist,
        addItem,
        insertItemAt,
        addGapMarker,
        addLiveItem,
        removeItem,
        removeItems,
        duplicateItem,
        reorderItems,
        clearRundown,
        updateItem,
        releaseHold,
        reconcileWithLibrary,
        reconcileAfterRestore,
        verifyRundownPaths,
        resolveItemsBatch,
        flushDeferredReconcile,
        // Getters, not state: volatile values must not fire the persist
        // plugin's deep watch (PERF-PLAN PR B).
        deferredReconcileItemIds: computed(() => deferredReconcileItemIds.value),
        serializeRundown,
        deserializeRundown,
        setPlaylistOnAir,
        setOnAirPlayingIndex,
        setOnAirPlayingItemById,
        currentPlayingItemId,
        currentPlayingInstanceId,
        clearOnAirState,
        resolveAssetFromApi,
        activePlayingUuid,
        playbackProgressPct: computed(() => playbackProgressPct.value),
        playbackCountdownStr: computed(() => playbackCountdownStr.value),
        updateTrigger,
        startPlaybackProgressTimer,
        stopPlaybackProgressTimer,
        restorePlaybackState,
        clockMs: computed(() => clockMs.value),
        activeItemsETAs,
        indexOfActiveItem,
        nowDisplayTime,
        nowDisplayDay,
        updateItemMetadata,
        lastTrimWarning,
        dismissTrimWarning,
        updateAssetTrim,
        clearSelection,
        selectItem,
        moveSelectionDelta,
        moveSelectionPage,
        extendSelectionDelta,
        moveSelectedItemsDelta,
        insertLibraryItems,
        moveRundownItems,
        copySelectionToClipboard,
        cutSelectionToClipboard,
        pasteClipboardAfterSelection,
        canPasteClipboard,
        playFromIndex,
        undo,
        redo,
        canUndo,
        canRedo,
        isRundownLocked,
        toggleRundownLock,
        nextPlayableItem
    };
}, {
    // Audit T1-8: `persist: true` serialised EVERY returned ref on every
    // mutation -- including up to 100 undo snapshots of the whole rundown,
    // the clipboard, and 4 Hz progress/clock refs -- into localStorage, with
    // quota errors swallowed. Persist only durable operator state, through a
    // storage wrapper that surfaces failures.
    persist: {
        pick: [
            'playlists',
            'activePlaylistId',
            'onAirPlaylistId',
            'currentPlayingItemId',
            'currentPlayingInstanceId',
            'isRundownLocked'
        ],
        // PERF F-08: coalesce the whole-playlists serialisation that every
        // structural mutation triggers; flushed on hide/unload. PERF-PLAN PR B:
        // the JSON itself is built at flush time, not on every change.
        ...createDeferredJsonPersistence(undefined, { debounceMs: 250 })
    }
});

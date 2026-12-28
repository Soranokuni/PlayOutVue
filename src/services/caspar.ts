import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { ask } from '@tauri-apps/plugin-dialog';
import { ref } from 'vue';
import { useSettingsStore } from '../stores/settings';
import { useRundownStore, type IngestorStatus } from '../stores/rundown';
import type { PlayoutAdvanceCallback, PlayoutItem, PlayoutService } from './playout';
import { hydrateItem, type RundownItem } from '../lib/rundownHydrator';
import {
    dispatchPlay,
    dispatchLoadbg,
    computeDurationMsFromTrim,
    prepareForkClip,
    dispatchForkItem,
    type ForkClip,
    type FrameTrimResult
} from '../lib/playoutDispatch';
import {
    FALLBACK_TAG,
    isFallbackTag,
    syncForkQueue,
    tagBase,
    takeTag,
    type EngineEvent,
    type EngineMode,
    type ForkQueueInfo,
    type ForkReply
} from '../lib/forkQueue';
import casparLayers from '../lib/casparLayers.json';
import { STATION_LOGO_EVENT, type StationLogo } from './graphicsBank';
import { crawlPayload, type CrawlPayload } from '../lib/crawlPayload';
import { advisoryStyleKey, advisoryTemplateName, buildAdvisoryCgData, createAdvisorySvgCache, type AdvisorySvgs } from '../lib/advisoryPayload';
import {
    ADVISORY_TEMPLATE,
    IDLE_ITEM_ID,
    graphicsModeFor,
    isLogoPage,
    layerAnswer,
    pageDraws,
    pagesAfterConnect,
    rowGraphicsActions,
    type GraphicsMode,
    type GraphicsTemplates,
    type OnairAction,
    type PageDraw,
    underLiveRule,
} from '../lib/graphicsLayers';
import { registerAssetReleaseHandler } from '../lib/assetRelease';
import { initEndGuard, registerPlayStart, activeGuard, stopEndGuard } from '../lib/endGuard';
import { clearPlaybackState, loadPlaybackState, savePlaybackState } from '../lib/playbackPersistence';
import { recordFrontendFault, resolveFrontendFaults } from '../lib/frontendFaults';
import { getAdvertisedMediaRoot, isMediaRootError } from '../lib/mediaRootContext';
import { fallbackHealth, normalizeFallbackClip } from '../lib/fallbackHealth';
import { classifyPlayoutFailure, shouldFlagItemFailure } from '../lib/playoutFailurePolicy';
import { PlaybackCoordinator, type PlaybackIntent } from '../lib/playbackCoordinator';
import { onCasparProcessStateChange, type CasparProcessStatus } from './casparProcess';
import { planEngineRecovery, type EngineLossSnapshot } from '../lib/engineRecovery';
import { createLiveLayer, JUST_PLAYED_MS } from '../lib/liveLayer';
import { createLiveSound } from '../lib/liveSound';
import {
    planRelaunchRecovery,
    rebaseOnEngineReplay,
    resolveAdoptionIndex,
    clipBase,
    type AdoptionHint,
    type BootInfo,
    type EngineAtRelaunch,
    type LivePlayback,
    type OnAirCheckpoint,
    type PlayoutCheckpoint,
    type RelaunchAction,
    type RelaunchInput,
    type RelaunchOffer,
} from '../lib/relaunchRecovery';

export const playbackCoordinator = new PlaybackCoordinator();

export const playStartTime = ref(0);
export const playStartIndex = ref(0);
// Advance dedup is UUID-keyed, not time-keyed: a time window also swallows
// legitimate advances for DIFFERENT items that follow a short clip closely
// (Rust latches advance_fired and the JS side then freezes). Only a duplicate
// advance for the SAME item inside the window is dropped.
let lastAdvanceUuid: string | null = null;
let lastAdvanceAt = 0;
const ADVANCE_DEDUP_WINDOW_MS = 1000;

const PROGRAM_CHANNEL = 1;
const FRAME_MS = 40;
const PAL_FPS = 25;
const RECONNECT_BASE_DELAY_MS = 750;
const RECONNECT_MAX_DELAY_MS = 15_000;
const RECONNECT_FOREGROUND_ATTEMPTS = 6;
const HEARTBEAT_INTERVAL_MS = 5_000;

// Dispatch retry policy: a manual take is single-shot today, so any transient
// dispatch failure (ingestor still copying the file / sidecar JSON not yet
// written, scanner probe lag, momentary CasparCG connection flap) throws and
// take() auto-advances to the NEXT item — the "trimmed clip sometimes skips"
// symptom. Retrying a few times absorbs those races; hard errors (missing
// file, broken trim, QC rejection) fail fast.
const DISPATCH_RETRY_ATTEMPTS = 3;
const DISPATCH_RETRY_DELAY_MS = 400;

/** Errors that retrying cannot fix — fail immediately. */
function isHardDispatchError(error: unknown): boolean {
    const msg = String((error as any)?.message || error || '').toLowerCase();
    return (
        isMediaRootError(error) ||
        msg.includes('degenerate trim') ||
        msg.includes('file not found') ||
        msg.includes('qc not passed') ||
        msg.includes('mezzanine_ok=false') ||
        msg.includes('critical')
    );
}

/**
 * dispatchPlay with bounded retries for transient failures. The Rust side is
 * also hardened with an ffprobe last-resort fallback, so in practice a retry
 * only fires on connection-level hiccups — but a single spurious throw must
 * never skip an item the operator explicitly took.
 */
async function dispatchPlayWithRetry(
    item: RundownItem,
    channel: number,
    layer: number,
    nextPath: string | null,
    resumeSeekMs = 0,
    token?: number
): Promise<{ durationMs: number; expectedOutMs: number } | null> {
    // A dispatch that outlives its play token is obsolete: abort silently
    // (no error, no retry) so a stale PLAY never lands on the AMCP channel
    // after a newer take()/play() took control (Bug B).
    const isStale = token !== undefined ? () => token !== playToken : undefined;
    let lastError: unknown;
    for (let attempt = 1; attempt <= DISPATCH_RETRY_ATTEMPTS; attempt++) {
        try {
            const result = await dispatchPlay(item, channel, layer, nextPath, resumeSeekMs, isStale, undefined, token);
            if (result === null) return null;
            return result;
        } catch (error) {
            lastError = error;
            if (isHardDispatchError(error) || attempt === DISPATCH_RETRY_ATTEMPTS) {
                throw error;
            }
            console.warn(
                `[CasparCG] dispatchPlay attempt ${attempt}/${DISPATCH_RETRY_ATTEMPTS} failed, retrying in ${DISPATCH_RETRY_DELAY_MS}ms:`,
                error
            );
            await new Promise((resolve) => setTimeout(resolve, DISPATCH_RETRY_DELAY_MS));
        }
    }
    throw lastError;
}

// Layer numbers on the program channel. A Rust test keeps `caspar_layers.rs`
// equal to this file.
export const CASPAR_LAYERS = casparLayers;

const jitter = () => Math.floor(Math.random() * 201) - 100;

interface CasparOscPayload {
    address: string;
    args: string[];
    positionMs?: number | null;
    durationMs?: number | null;
    receivedAt: string;
}

interface PlaybackTickPayload {
    positionMs: number;
    durationMs: number;
    currentUuid: string | null;
}

interface PlaybackAdvancePayload {
    currentUuid: string | null;
    reason: string;
}

export const isCasparConnected = ref(false);
export const isCasparPlaying = ref(false);

/// A page of ours on a graphics layer.
interface GraphicsPage {
    layer: number;
    /// It runs there: `CG UPDATE` from now on, no reload and no blink.
    loaded: boolean;
    /// Goes up when the layer is cleared: a `CG ADD` sent before that and
    /// answered after it has not loaded anything.
    cleared: number;
}
const graphicsPage = (layer: number): GraphicsPage => ({ layer, loaded: false, cleared: 0 });
/// Layer 32: the badge and its texts, and in combined mode the logo and the tag too.
const badgePage = graphicsPage(casparLayers.explanation);
/// Layer 30: the station logo and the show tag, in split mode only.
const logoPage = graphicsPage(casparLayers.stationLogo);
/// Which of the two draws the logo. Changes only through `setGraphicsMode`.
let graphicsMode: GraphicsMode = 'combined';
/// Desired state, reconciled against the engine on every connect: every page of
/// the mode is loaded, also while nothing plays, so that the next row only has to
/// update them. True from the first draw until an explicit clear.
let graphicsWanted = false;
/// The Aether before this one had the logo on its own layer. Asked once, at the first connect.
let hadLogoPage = false;

function forgetPage(page: GraphicsPage) {
    page.loaded = false;
    page.cleared += 1;
}
export const currentCasparTime = ref('00:00:00:00');
export const currentCasparMs = ref(0);
export const currentCasparDurationMs = ref(0);
export const manualTakeFailure = ref<{ itemId: string; filename: string; message: string } | null>(null);

// --- UUID-keyed queue (plan §2.2) ---
// The queue is an ordered array; the current item is tracked by a stable key
// (playoutvueId || local id) instead of a positional index. refreshQueue() can
// reorder/replace the list without losing the current item's identity, which
// fixes the index-space desync where advanceNext advanced the wrong item.
let queuedItems: PlayoutItem[] = [];
let currentKey: string | null = null;
let timelineTimers: ReturnType<typeof setTimeout>[] = [];

function queueKey(item: PlayoutItem): string {
    return item.id;
}

/// True when `items` holds the entry identified by `key`. Exported for tests.
export function queueContainsKey(items: readonly PlayoutItem[], key: string | null): boolean {
    if (!key) return false;
    return items.some((item) => queueKey(item) === key);
}

/// Test-only introspection of the live queue snapshot and on-air key.
/// Never use from production code -- the queue is owned by this module.
export const __playoutQueueTestHooks = {
    getQueuedItems: () => queuedItems,
    getCurrentKey: () => currentKey,
    setState(items: PlayoutItem[], key: string | null, playing: boolean) {
        queuedItems = items.map((i: any) => ({ ...i }));
        claimCurrentKey(key);
        isCasparPlaying.value = playing;
        invalidatePreloads();
    },
};

/// Resolve the LIVE store item by id. The queue snapshot (`queuedItems`) is a
/// shallow copy taken at play() time; ingestor trim resolution writes
/// `trim_in_ms`/`trim_out_ms` to the store asynchronously and only re-syncs
/// the snapshot through the debounced `refreshQueue`. Preloading and natural
/// advances must read the live item so a LOADBG/PLAY never uses stale
/// zeroed trims (Bug A — "plays from frame 0 instead of the in-point").
const findLiveItemById = (id: string): PlayoutItem | null => {
    try {
        const store = useRundownStore();
        for (const playlist of store.playlists) {
            const found = playlist.items.find((i) => i.id === id);
            if (found) return found as PlayoutItem;
        }
    } catch {
        // store unavailable (early boot / SSR) — fall back to the snapshot
    }
    return null;
};

/// Normalized basename (lowercase, no extension) for comparing preloaded vs
/// live clip paths without media-root/absolute-path noise.
const normBasename = (p: string) => {
    const s = String(p || '').replace(/\\/g, '/').toLowerCase();
    const base = s.split('/').pop() || s;
    return base.replace(/\.[^./\\]+$/, '');
};

// --- Crash-resume state (plan §C) ---
// If CasparCG dies mid-clip and restarts, the producer is gone but our queue,
// rundown store and persisted playback state survive. On reconnect we decide
// (a) it was a transient blip and ticks resumed → do nothing, or (b) the
// producer truly restarted → re-issue PLAY ... SEEK at the crash-time position
// (or auto-advance if the clip finished during downtime).
let wasPlayingOnDisconnect = false;
let resumeEvalTimer: ReturnType<typeof setTimeout> | null = null;
let resumeEvalToken = -1;
let resumeInFlight = false;
let lastOscTickAtMs = 0;
/** Resume seek (ms into the current item's content) for the next playItemAt dispatch. */
let pendingResumeSeekMs = 0;
const RESUME_EVAL_DELAY_MS = 2000;
const RESUME_TICK_SURVIVAL_MS = 1500;
/// Pause between a fresh engine accepting AMCP and the recovery PLAY, so the
/// channel's consumers have finished initialising.
const ENGINE_SETTLE_MS = 300;

// --- Engine-loss recovery ---
// The engine is lost when AMCP drops and the OSC clock falls silent, or when
// the process supervisor reports it gone. From that moment nothing is on air:
// the producer, the AUTO background and every CG layer died with the engine.
// PlayOut then (1) freezes: fences every in-flight dispatch and Rust advance,
// stops the progress clock, so the rundown does not "roll" through clips no
// one sees; (2) waits for any engine to answer (a supervisor relaunch, an
// external launcher, the operator's Relaunch); (3) reconciles the graphics
// layers against what should be on air and resumes the interrupted clip from
// where it stopped (lib/engineRecovery.ts decides).
export type EngineRecoveryPhase = 'idle' | 'outage' | 'restoring' | 'restored' | 'held' | 'failed';
export interface EngineRecoveryState {
    phase: EngineRecoveryPhase;
    since: number;
    itemId: string | null;
    filename: string | null;
    positionMs: number;
    message: string;
}
export const engineRecovery = ref<EngineRecoveryState>({
    phase: 'idle', since: 0, itemId: null, filename: null, positionMs: 0, message: '',
});
let engineLoss: EngineLossSnapshot | null = null;
let outageProbeTimer: ReturnType<typeof setTimeout> | null = null;
let recoveryInFlight = false;
/// Bumped by every operator play/take/stop; a recovery started under an
/// older epoch stands down instead of overriding the operator.
let recoveryEpoch = 0;
/// The supervisor saw the engine process exit (crashed/stopped, or a relaunch
/// under way after an exit). Cleared by the next successful handshake.
let engineExitObserved = false;
/// Set when the supervisor reports the engine gone; the next handshake then
/// treats every layer as empty unless INFO proves otherwise.
let engineRestartSuspected = false;
/// Fork mode: the engine events that aired while PlayOut was away (the
/// `EVENTS` replay of the last `caspar_engine_detect`), for the relaunch plan.
let forkReplay: EngineEvent[] = [];
/// OSC positions after a resumed PLAY count from the resume point (the
/// producer was SEEKed past it). Everything that shows or persists a position
/// adds this back so the clock, the progress bar and a second crash all see
/// the position into the item's trimmed window.
let onAirResumeOffset: { key: string; offsetMs: number } | null = null;

const resumeOffsetFor = (key: string | null | undefined) =>
    key && onAirResumeOffset?.key === key ? onAirResumeOffset.offsetMs : 0;

function setEngineRecovery(phase: EngineRecoveryPhase, message: string, extra: Partial<EngineRecoveryState> = {}) {
    engineRecovery.value = { ...engineRecovery.value, phase, message, since: Date.now(), ...extra };
    const level = phase === 'failed' || phase === 'outage' ? 'error' : 'info';
    invoke('push_diagnostic_log', { level, scope: 'caspar-recovery', message: `[${phase}] ${message}` }).catch(() => {});
}

/// An operator play/take/stop owns the channel: drop any pending recovery.
function cancelEngineRecovery() {
    recoveryEpoch += 1;
    engineLoss = null;
    if (relaunchOffer.value) {
        clearRelaunchTimer();
        relaunchOffer.value = null;
        invoke('recovery_note', { event: 'relaunch-offer-withdrawn', detail: 'operator took control' }).catch(() => {});
    }
    consumeRelaunchCandidate();
    if (outageProbeTimer) {
        clearTimeout(outageProbeTimer);
        outageProbeTimer = null;
    }
    if (engineRecovery.value.phase === 'outage') {
        setEngineRecovery('idle', 'The operator took control during the outage; automatic resume cancelled');
    }
}

export function dismissEngineRecovery() {
    if (engineRecovery.value.phase === 'outage' || engineRecovery.value.phase === 'restoring') return;
    engineRecovery.value = { ...engineRecovery.value, phase: 'idle', message: '' };
}

// --- PlayOut relaunch recovery (src-tauri/src/recovery.rs, lib/relaunchRecovery.ts) ---
// The Rust checkpoint says what was on air when PlayOut last ran. On the first
// handshake of a page, a clip CasparCG is still playing is adopted by that
// identity; if nothing of ours is playing, the operator gets a plan with a
// countdown (resume / join the schedule / stay off air).
let bootInfo: BootInfo | null = null;
let bootInfoPromise: Promise<void> | null = null;
/// Rust answered: its checkpoint supersedes the localStorage snapshot.
let rustCheckpointAvailable = false;
let relaunchCandidate: {
    checkpoint: PlayoutCheckpoint;
    onAir: OnAirCheckpoint;
    source: 'relaunch' | 'ui-reload';
} | null = null;
let relaunchTimer: ReturnType<typeof setTimeout> | null = null;
/// A clip frozen on its last frame is finished, not playing.
const PRODUCER_ENDED_TOLERANCE_MS = 500;

export interface RelaunchOfferAction {
    action: RelaunchAction;
    label: string;
    primary: boolean;
}

export interface RelaunchOfferView {
    offer: RelaunchOffer;
    playlistId: string;
    actions: RelaunchOfferAction[];
    wasFilename: string;
    wasPositionMs: number;
    lostAtMs: number;
    previousSession: 'crashed' | 'closed' | 'ui-reload';
    crashLoop: boolean;
    /** Wall-clock time the primary action runs by itself; null = paused or never. */
    deadlineMs: number | null;
}
export const relaunchOffer = ref<RelaunchOfferView | null>(null);

async function ensureBootInfo() {
    if (bootInfoPromise) return bootInfoPromise;
    bootInfoPromise = (async () => {
        try {
            const info = await invoke<BootInfo | null>('recovery_boot_info');
            if (!info) return;
            bootInfo = info;
            rustCheckpointAvailable = true;
            const source = info.previousHandled ? 'ui-reload' : 'relaunch';
            const checkpoint = info.previousHandled ? info.liveCheckpoint : info.previousCheckpoint;
            // Desired graphics state from before the restart: the reconnect
            // reconciliation restores the station ID even before any take.
            if (checkpoint?.graphics?.advisoryOnAir || checkpoint?.graphics?.logoOnAir) graphicsWanted = true;
            hadLogoPage = !!checkpoint?.graphics?.logoOnAir;
            if (checkpoint?.onAir) {
                relaunchCandidate = { checkpoint, onAir: checkpoint.onAir, source };
            } else if (!info.previousHandled) {
                invoke('recovery_ack_previous').catch(() => {});
            }
        } catch (error) {
            // No recovery backend (browser preview) or an older binary.
            console.info('[CasparCG] Recovery checkpoint unavailable', error);
        }
    })();
    return bootInfoPromise;
}

function consumeRelaunchCandidate() {
    if (!relaunchCandidate) return;
    relaunchCandidate = null;
    invoke('recovery_ack_previous').catch(() => {});
}

function clearRelaunchTimer() {
    if (relaunchTimer) clearTimeout(relaunchTimer);
    relaunchTimer = null;
}

/// The operator is reading the plan: stop the countdown, keep the offer.
export function pauseRelaunchCountdown() {
    if (!relaunchOffer.value || relaunchOffer.value.deadlineMs == null) return;
    clearRelaunchTimer();
    relaunchOffer.value = { ...relaunchOffer.value, deadlineMs: null };
}

const nonNegativeInt = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/// Only what the advisory template needs, so the checkpoint stays small.
const compactComplianceItem = (item: PlayoutItem | null) => item ? {
    id: item.id,
    type: item.type,
    complianceRating: item.complianceRating,
    complianceText: item.complianceText,
    complianceDescriptors: item.complianceDescriptors,
    tp_flag: (item as any).tp_flag,
    content_type: (item as any).content_type,
} : null;

function checkpointContext() {
    let store: ReturnType<typeof useRundownStore> | null = null;
    try { store = useRundownStore(); } catch { /* early boot */ }
    let onAir: Record<string, unknown> | null = null;
    if (currentKey && (isCasparPlaying.value || engineLoss)) {
        const key = currentKey;
        const item = findLiveItemById(key) ?? queuedItems.find((it) => queueKey(it) === key) ?? null;
        if (item) {
            const hydrated = hydratePlayoutItem(item);
            const index = queuedItems.findIndex((it) => queueKey(it) === key);
            const next = index >= 0 ? queuedItems[index + 1] : undefined;
            onAir = {
                uuid: key,
                playlistId: store?.onAirPlaylistId ?? null,
                path: item.path || item.shortPath || '',
                filename: item.filename || '',
                trimInMs: nonNegativeInt(hydrated.trim_in_ms),
                trimOutMs: nonNegativeInt(hydrated.trim_out_ms),
                durationMs: nonNegativeInt(currentCasparDurationMs.value || itemDurationMs(item)),
                resumeOffsetMs: nonNegativeInt(resumeOffsetFor(key)),
                isLive: item.type === 'live',
                nextUuid: next ? queueKey(next) : null,
                nextPath: next ? (next.path || next.shortPath || null) : null,
                playGeneration: nonNegativeInt(playToken),
            };
        }
    }
    const settings = getSettingsSnapshot();
    return {
        onAir,
        graphics: {
            advisoryOnAir: graphicsWanted,
            logoOnAir: graphicsWanted && graphicsMode === 'split',
            advisoryItem: compactComplianceItem(lastAppliedComplianceItem),
            crawlActive: !!settings.cgCrawlActive,
            crawlText: settings.cgCrawlText || '',
        },
        rundownRevision: nonNegativeInt((store as any)?.rundownRevision),
    };
}

/// Hand the on-air identity to the Rust checkpoint. An empty event updates
/// the checkpoint without an as-run entry (graphics refreshes).
function pushCheckpoint(event: string) {
    invoke('recovery_checkpoint_update', { event, context: checkpointContext() }).catch(() => {});
}

function pickRecoveryPlaylistId(
    store: ReturnType<typeof useRundownStore>,
    preferred: string | null | undefined,
    keys: Array<string | null | undefined>,
    producerPath: string
): string | null {
    const exists = (id: string | null | undefined) => !!id && store.playlists.some((pl) => pl.id === id);
    if (exists(preferred)) return preferred!;
    for (const key of keys) {
        if (!key) continue;
        const holder = store.playlists.find((pl) => pl.items.some((it) => it.id === key));
        if (holder) return holder.id;
    }
    if (exists(store.onAirPlaylistId)) return store.onAirPlaylistId!;
    if (producerPath) {
        const base = clipBase(producerPath);
        const holder = store.playlists.find((pl) => pl.items.some((it: any) => clipBase(it.path || it.shortPath || it.filename || '') === base));
        if (holder) return holder.id;
    }
    return store.currentPlaylist?.id ?? null;
}

async function fetchLivePlayback(): Promise<LivePlayback | null> {
    try {
        return (await invoke<LivePlayback | null>('recovery_live_playback')) ?? null;
    } catch {
        return null;
    }
}

const actionLabel = (action: RelaunchAction, queue: readonly PlayoutItem[]) => {
    if (action.kind === 'hold') return 'Stay off air';
    const name = queue[action.index]?.filename || 'item';
    const at = action.seekMs > 0 ? ` at ${formatTimecode(action.seekMs)}` : ' from its start';
    return action.kind === 'join' ? `Join schedule: "${name}"${at}` : `Resume "${name}"${at}`;
};

/// Nothing of ours is playing after a relaunch: build the plan and offer it.
function offerRelaunchRecovery(candidate: NonNullable<typeof relaunchCandidate>, engine: EngineAtRelaunch) {
    if (isCasparPlaying.value) {
        consumeRelaunchCandidate();
        return;
    }
    const store = useRundownStore();
    const { onAir, checkpoint } = candidate;
    const playlistId = pickRecoveryPlaylistId(store, onAir.playlistId, [onAir.uuid], '');
    if (!playlistId) {
        consumeRelaunchCandidate();
        return;
    }
    const queue = store.getPlayableItems(playlistId).map((i: any) => ({ ...i })) as PlayoutItem[];
    queuedItems = queue;
    const settings = getSettingsSnapshot() as any;
    const schedule = queue.map((it) => {
        const live = findLiveItemById(queueKey(it)) ?? it;
        return { id: queueKey(it), type: live.type, ingestorStatus: live.ingestorStatus, durationMs: Math.round(itemDurationMs(live)) };
    });
    let input: RelaunchInput = {
        key: onAir.uuid,
        positionMs: onAir.positionMs,
        durationMs: onAir.durationMs,
        nextKey: onAir.nextUuid ?? null,
        writtenAtMs: checkpoint.writtenAtMs,
        paused: onAir.paused,
    };
    // Fork mode: the engine kept airing its queue after PlayOut died, and
    // its fallback may be on air now. Plan from the last row it really
    // aired, not from the checkpoint, or the resume re-airs those rows.
    const rebased = isForkMode()
        ? rebaseOnEngineReplay(input, forkReplay.filter((e) => e.tag !== FALLBACK_TAG), schedule, tagBase, channelTicksPerSecond())
        : null;
    forkReplay = [];
    if (rebased) {
        input = { ...rebased.input, paused: false };
        engine = rebased.engine;
    }
    // AE-4: the engine holds the air with its fillers / slate.
    const onFallback = isForkMode() && isFallbackTag(forkForegroundTag);
    if (onFallback) engine = 'fillers';
    const offer = planRelaunchRecovery(
        input,
        schedule,
        engine,
        Date.now(),
        {
            resumeWithinMs: Number(settings.relaunchResumeWithinS ?? 30) * 1000,
            joinWithinMs: Number(settings.relaunchJoinWithinMin ?? 30) * 60_000,
            // "Resume after a restart" off: never act without the operator.
            countdownS: settings.autoResumeAfterRestart === false ? 0 : Number(settings.relaunchCountdownS ?? 10),
        },
        { crashLoop: !!bootInfo?.crashLoop }
    );

    const actions: RelaunchOfferAction[] = [
        { action: offer.primary, label: actionLabel(offer.primary, queue), primary: true },
        ...offer.alternatives.map((action) => ({ action, label: actionLabel(action, queue), primary: false })),
    ];
    if (offer.primary.kind !== 'hold') {
        const holdLabel = onFallback ? (fallbackHealth.mode === 'list' ? 'Stay on fillers' : 'Stay on the fallback') : 'Stay off air';
        actions.push({ action: { kind: 'hold', index: -1, seekMs: 0 }, label: holdLabel, primary: false });
    }
    const previous = bootInfo?.previousSession;
    relaunchOffer.value = {
        offer,
        playlistId,
        actions,
        wasFilename: onAir.filename || onAir.uuid,
        wasPositionMs: onAir.positionMs,
        lostAtMs: checkpoint.writtenAtMs,
        previousSession: candidate.source === 'ui-reload' ? 'ui-reload' : (previous && !previous.clean ? 'crashed' : 'closed'),
        crashLoop: !!bootInfo?.crashLoop,
        deadlineMs: offer.autoConfirmS != null ? Date.now() + offer.autoConfirmS * 1000 : null,
    };
    clearRelaunchTimer();
    if (offer.autoConfirmS != null) {
        const primary = offer.primary;
        relaunchTimer = setTimeout(() => {
            relaunchTimer = null;
            void resolveRelaunchOffer(primary);
        }, offer.autoConfirmS * 1000);
    }
    invoke('recovery_note', {
        event: 'relaunch-offer',
        uuid: onAir.uuid,
        filename: onAir.filename,
        positionMs: nonNegativeInt(onAir.positionMs),
        detail: `${actions[0]!.label} (${offer.reason}; off air ${Math.round(offer.offAirMs / 1000)} s)`,
    }).catch(() => {});
}

/// Carry out the operator's (or the countdown's) choice.
export async function resolveRelaunchOffer(action: RelaunchAction) {
    const view = relaunchOffer.value;
    if (!view) return;
    clearRelaunchTimer();
    relaunchOffer.value = null;
    consumeRelaunchCandidate();
    const store = useRundownStore();
    const queue = store.getPlayableItems(view.playlistId).map((i: any) => ({ ...i })) as PlayoutItem[];
    const label = actionLabel(action, queue);
    invoke('recovery_note', { event: `relaunch-${action.kind}`, detail: label }).catch(() => {});

    if (action.kind === 'hold') {
        // Leave the engine exactly as it is; clear only PlayOut's idea of
        // what is on air, and bring the station ID back.
        claimCurrentKey(null);
        isCasparPlaying.value = false;
        store.clearOnAirState();
        clearPlaybackState();
        if (isGraphicsMissing() && isCasparConnected.value) {
            await casparPlayoutService.applyComplianceForItem?.(idleStationIdItem()).catch(() => {});
        }
        pushCheckpoint('hold');
        setEngineRecovery('held', `PlayOut restarted; "${view.wasFilename}" was not resumed. Take an item to go back on air`);
        return;
    }

    const target = queue[action.index];
    if (!target) {
        setEngineRecovery('failed', `PlayOut restarted but the planned item is no longer in the rundown. Take an item manually`);
        return;
    }
    const playlist = store.playlists.find((pl) => pl.id === view.playlistId);
    const visibleIndex = playlist ? playlist.items.findIndex((it) => it.id === target.id) : -1;
    if (visibleIndex >= 0) store.setPlaylistOnAir(view.playlistId, visibleIndex);
    setEngineRecovery('restoring', label.replace(/^Resume/, 'Resuming').replace(/^Join schedule/, 'Joining the schedule'), {
        itemId: target.id,
        filename: target.filename ?? null,
        positionMs: action.seekMs,
    });
    try {
        await casparPlayoutService.play(queue, action.index, action.seekMs);
    } catch (error) {
        console.error('[CasparCG] Relaunch recovery failed', error);
    }
    if (isCasparPlaying.value && currentKey === target.id) {
        const offAirS = ((Date.now() - view.lostAtMs) / 1000).toFixed(0);
        setEngineRecovery('restored', `PlayOut restarted: ${label}; back on air (checkpoint ${offAirS} s old)`, {
            itemId: target.id,
            filename: target.filename ?? null,
            positionMs: action.seekMs,
        });
    } else {
        setEngineRecovery('failed', `PlayOut restarted but "${target.filename || target.id}" could not be played. Take an item manually`);
    }
}

function parseTimeToMs(t: string | number): number {
    if (typeof t === 'number') return t * 1000;
    const parts = String(t).split(':').map(Number);
    if (parts.length === 2) {
        return ((parts[0] || 0) * 60 + (parts[1] || 0)) * 1000;
    } else if (parts.length === 3) {
        return (((parts[0] || 0) * 60 + (parts[1] || 0)) * 60 + (parts[2] || 0)) * 1000;
    }
    const parsed = parseFloat(t);
    return isNaN(parsed) ? 0 : parsed * 1000;
}

let onAdvanceCallback: PlayoutAdvanceCallback | null = null;
let playToken = 0;
// AUTO background ownership is distinct from foreground playback ownership.
// A rundown edit must cancel an in-flight LOADBG without cancelling the
// on-air item (which would otherwise turn a safe edit into a hard cut).
let preloadGeneration = 0;
/// The LOADBG AUTO currently being dispatched, so two preloads released by the
/// same first-frame confirmation do not both reload the background.
let preloadInFlight: { key: string; generation: number } | null = null;
let consecutiveSkips = 0;
const MAX_CONSECUTIVE_SKIPS = 3;
// Audit F-4: pace automatic skips so a run of bad rows is legible on air and
// in the log, instead of a 200 ms burst of failed takes.
const INTER_SKIP_DELAY_MS = 1000;
let advanceInFlight = false;
let feedbackListenerPromise: Promise<void> | null = null;
let feedbackUnlisten: (() => void) | null = null;
let tickUnlisten: (() => void) | null = null;
let advanceUnlisten: (() => void) | null = null;
let confirmUnlisten: (() => void) | null = null;
let positionConfirmUnlisten: (() => void) | null = null;
let prematureTransitionUnlisten: (() => void) | null = null;
let templateDeployedUnlisten: (() => void) | null = null;
let stationLogoUnlisten: (() => void) | null = null;
let lastAppliedComplianceItem: PlayoutItem | null = null;
/** When the last graphics command of our own (not of a row's `ONAIR` lines) was answered. */
let advisoryDrawnAt = 0;
/** The engine can report a cut this much after it made it, and after a command of ours that came later. */
const LATE_CUT_REPORT_MS = 2_000;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let reconnectRequested = false;
/** Engines that Aether ended. A STOP that hung with one of them sends nothing to the next one. */
let enginesEnded = 0;
let reconnectInFlight: Promise<void> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

// Track which items have been successfully preloaded via LOADBG AUTO.
// The natural advance path assumes CasparCG auto-transitioned to the
// preloaded clip. If the preload failed (e.g. ingestor not ready), there
// is nothing to auto-transition to and the screen would freeze. By
// checking this set, advanceToNext can fall back to playItemAt (which
// sends an explicit PLAY) when the preload didn't happen.
const preloadedKeys = new Set<string>();

// Trim fingerprint of every successful preload (keyed by queue key). The
// natural advance validates the on-air transition against the LIVE item's
// current trim; a mismatch means the LOADBG carried stale (zeroed) trim and
// the AUTO transition would play from frame 0 — force a hard PLAY instead
// (validate-on-advance, plan Phase 1).
const preloadedFingerprints = new Map<string, { trimInMs: number; trimOutMs: number; path: string }>();

const invalidatePreloads = () => {
    preloadGeneration += 1;
    preloadedKeys.clear();
    preloadedFingerprints.clear();
};

const preloadMatchesItem = (key: string, item: PlayoutItem) => {
    const fingerprint = preloadedFingerprints.get(key);
    if (!fingerprint) return false;
    const hydrated = hydratePlayoutItem(item);
    return fingerprint.trimInMs === hydrated.trim_in_ms
        && fingerprint.trimOutMs === hydrated.trim_out_ms
        && normBasename(fingerprint.path) === normBasename(item.path || item.shortPath || '');
};

// ── PlayOut fork mode (CASPAR-FORK-INTEGRATION-HANDOFF.md) ─────────────────
// With the fork, the engine plays the queued rows back to back and reports
// each cut as an `onair <tag>` event (tag = row id). PlayOut keeps a short
// window of the next rows queued, attaches each row's graphics as `ONAIR`
// lines when it queues the row, and reacts to the events. The OSC advance
// inference, the first-frame gates and the single-slot LOADBG preload are not
// used. A stock engine (or one not yet detected) keeps the code path above.

/** Decided on every (re)connect by `QUEUE 1-10 INFO` (handoff D1). */
export const engineMode = ref<EngineMode>('unknown');
const isForkMode = () => engineMode.value === 'fork';

/** Handoff D3: the next row plus one more. Each queued clip holds a decoder. */
const FORK_QUEUE_DEPTH_DEFAULT = 2;
const FORK_QUEUE_DEPTH_MAX = 8;
const FORK_ROW_RETRY_MS = 1000;
const FORK_ROW_MAX_RETRIES = 10;
/** A row whose asset is being deleted is not queued again for this long. */
const FORK_RELEASED_ASSET_HOLD_MS = 60_000;

interface ForkClipRecord extends ForkClip {
    rowId: string;
    /** As it was then: the row can be deleted while its clip plays on. */
    item?: PlayoutItem;
    tag: string;
    fingerprint: string;
    /** `forkStyleKey()` of its graphics. A take is drawn with the design of that moment. */
    style?: string;
    /** The mode its `ONAIR` lines were made for. Made for the other one, they draw two logos or none. */
    mode?: GraphicsMode;
    /** Its `ONAIR` lines add the page of layer 32 (instead of updating it). */
    addsTemplate: boolean;
    /** The same for the page of the logo, layer 30. */
    addsLogo?: boolean;
    /** They take our logo page off layer 30: one page draws everything again. */
    clearsLogo?: boolean;
    /** A take that takes the live source off. */
    clearsLive?: number | false;
}

/** Every clip PlayOut tagged on layer 10 (takes and queued rows), by tag. */
const forkClips = new Map<string, ForkClipRecord>();
/**
 * Tags waiting behind the logical foreground, in engine order. Only these may
 * claim a natural cut: a take empties the list synchronously, so a cut the
 * engine makes from the old queue during the take cannot claim the channel.
 */
let forkWaitingTags: string[] = [];
/** The queue of an Aether before this one, when a take came before the adoption. */
let forkOldTags: string[] = [];
/** The logical foreground: the take just PLAYed, or the item last reported on air. */
let forkForegroundTag: string | null = null;
/** When the item on air reaches its end, by our clock. 0: not known. */
let forkOnAirEndsAt = 0;
/**
 * Closer to the cut than this, a new design does not touch the next clip. Queued again so late it
 * is not decoded in time, and the clip on air freezes on its last frame (4 frames at 0.3 s).
 */
const FORK_DESIGN_GUARD_MS = 3_000;
/** A take whose `onair` has not arrived yet. */
let forkPendingTakeTag: string | null = null;
/** The last one that the engine was told to play, until its first frame, also when a newer take is being prepared. */
let forkStartingTag: string | null = null;
let forkTakeCounter = 0;
/**
 * When the engine had its `PLAY`. The engine runs on this PC and stamps its reports with the same
 * clock: another row from before that is a cut of the old queue.
 */
let forkTakeTakenAt = 0;
/** Longer than such a report is on its way. If the clock was set meanwhile, it counts no more. */
const OLD_REPORT_MS = 5_000;
let isOldReportPossible = false;
const SOUND_OF_CLIP = `MIXER ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.video} VOLUME`;
/** Longer than a page needs for its next picture. */
const PAGE_DRAWS_MS = 100;
/** One page draws the logo too: its layer has to stay, and the page hides the rest itself. Until it is known, it may do so for an Aether before this one. */
let isHiddenByPage = true;
/**
 * The badge and the warning of the clip under the Live button. The rows that cut in under it go on
 * drawing theirs, unseen, so that the right ones are there on the way back.
 */
function badgeUnderLive(isSeen: boolean): string[] {
    const layer = `${PROGRAM_CHANNEL}-${badgePage.layer}`;
    const byPage = `CG ${layer} INVOKE 1 "${underLiveRule(isSeen)}"`;
    if (isSeen) return [`MIXER ${layer} OPACITY 1`, ...(isHiddenByPage && badgePage.loaded ? [byPage] : [])];
    isHiddenByPage = graphicsMode === 'combined';
    if (!isHiddenByPage) return [`MIXER ${layer} OPACITY 0`];
    return badgePage.loaded ? [byPage] : [];
}
const clipBackLines = () => [...(isForkMode() ? [`${SOUND_OF_CLIP} 1`] : []), ...badgeUnderLive(true)];
const asAction = (cmd: string): OnairAction => ({ kind: 'command', cmd });
/** What was last asked for the show tag, and whether the page of the logo took it. */
let tagWanted: { isSeen: boolean; source: string | null; isDone: boolean } = { isSeen: true, source: null, isDone: true };
/**
 * The show tag goes and comes back with the badge. With a page of its own the logo stays on air, so
 * the page hides the tag itself. No law asks for the tag: nothing waits for this, and nothing fails with it.
 */
function tagUnderLive(isSeen: boolean, source: string | null = null): void {
    tagWanted = { isSeen, source, isDone: false };
    void sendTag();
}
/** Its answer says nothing about the connection: that belongs to the handshake, which finds the page again. */
async function sendTag(): Promise<void> {
    const order = tagWanted;
    const { isSeen, source } = order;
    const rule = `CG ${PROGRAM_CHANNEL}-${logoPage.layer} INVOKE 1 "${underLiveRule(isSeen)}"`;
    order.isDone = false;
    for (let tries = 0; tries < 10 && order === tagWanted && !order.isDone && logoPage.loaded;) {
        if (isCasparConnected.value) {
            tries += 1;
            try {
                await (source ? attachForkOnair(source, [asAction(rule)], CASPAR_LAYERS.live) : sendRawCommandCore(rule));
                order.isDone = true;
                return;
            } catch { /* Asked again. */ }
        }
        await wait(1000);
    }
}
/** A page that was just loaded shows the tag. */
function logoPageIsNew(): void {
    logoPage.loaded = true;
    if (!tagWanted.isSeen) void sendTag();
}
/** All of them at once: a source that is asked for next holds the engine while it opens. */
async function sendAll(commands: string[]): Promise<void> {
    await Promise.all(commands.map((command) => sendRawCommand(command).catch(async (error) => {
        // A page that is not there hides nothing.
        if (!command.startsWith('CG ') || await probeLayerOccupancy(badgePage.layer) !== 'empty') throw error;
    })));
}
const liveSound = createLiveSound({
    isAble: () => isForkMode(),
    isConnected: () => isCasparConnected.value,
    cover(tag, by) {
        // The show tag last: the engine answers one line at a time, and the badge does not wait for it.
        return attachForkOnair(tag, [`${SOUND_OF_CLIP} 0`, ...(by === 'button' ? badgeUnderLive(false) : [])].map(asAction), CASPAR_LAYERS.live)
            .finally(() => { if (by === 'button') tagUnderLive(false, tag); });
    },
    async drawRow(tag) {
        const item = liveLayer.last()?.item;
        const early = liveRowEarly;
        liveRowEarly = null;
        if (item) await drawLiveRow(early?.token === playToken && early.item.id === item.id ? early.item : findLiveItemById(item.id) ?? item, tag);
    },
    async isRowSeen(tag) {
        if (!await isLiveSeen(tag)) return false;
        // The last word for the row counts, also when something else was drawn, or waited for this frame.
        const waiting = liveRowWaiting();
        const item = waiting ?? lastAppliedComplianceItem;
        if (!item || item.id !== liveLayer.last()?.item?.id || liveSound.tag() !== tag) return false;
        if (waiting) liveRowAsk = { item, tag, isDrawn: true };
        // The page leaves the texts of the same row running. One page for everything would start them again.
        const isRight = graphicsMode === 'combined' && (!badgePage.loaded || (liveRowLines?.tag === tag && liveRowLines.item === item));
        if (!isRight) await drawGraphics(item, tag);
        return true;
    },
    hideBadge() {
        return sendAll(badgeUnderLive(false)).finally(() => tagUnderLive(false));
    },
    async showBadge() {
        // Without the tag: an engine that is slow to answer would hold the way back.
        await sendAll(badgeUnderLive(true));
        // The page draws it a little later, not on the frame of the command.
        return isHiddenByPage ? PAGE_DRAWS_MS : 0;
    },
    async isGone(isStill) {
        // What we clear ourselves, and what comes after it, sees to its own rating.
        const gone = liveLayer.source.value;
        if (!gone || isTakeOnItsWay() || (gone.by === 'row' && gone.item?.id !== lastAppliedComplianceItem?.id)) return;
        await (await ratingUnderLive())(() => isStill() && liveLayer.last() === gone && !isTakeOnItsWay());
    },
    restore() {
        const isBack = sendAll(clipBackLines());
        tagUnderLive(true);
        return isBack;
    },
    onLayer: () => probeLayerOccupancy(CASPAR_LAYERS.live),
});
const liveLayer = createLiveLayer<PlayoutItem>(
    (command) => sendRawCommand(command), `CLEAR ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.live}`, () => isCasparConnected.value, liveSound,
);
/** The source of the Live button is up. */
export const isLiveActive = liveLayer.isButtonOn;
/** The live row on its way has no graphics yet, or those of the fallback were drawn after them. */
let isLiveRatingLost = false;
/** No row went on air since STOP or the end of the rundown: a take that fails leaves it so. */
let isOffAir = true;
/**
 * The last clip of ours that went on air, and its end. It may still play where nothing else tells:
 * under a live row, or after its row was deleted.
 */
let lastClip: { tag: string; ended?: EngineEvent } | null = null;
/** With this `playToken` a take failed over a clip that has nothing behind it: its end moves the rundown on. */
let waitsForEnd: number | null = null;
/** The `playToken` under which Aether, with nothing on air, looks for the next row that plays. */
let searchToken: number | null = null;
let forkLiveTimer: ReturnType<typeof setTimeout> | null = null;
/** The live row that comes back from the Live button started then. */
let returningLiveSince: number | null = null;
let forkRowRetryTimer: ReturnType<typeof setTimeout> | null = null;
let forkRowRetries = 0;
let forkSyncRunning = false;
let forkSyncDirty = false;
/** Resolves when the running refill loop ends. */
let forkSyncIdle: Promise<void> = Promise.resolve();
const forkReleasedAssets = new Map<string, number>();
let engineEventUnlisten: (() => void) | null = null;
let liveLeftUnlisten: (() => void) | null = null;
let engineInstanceUnlisten: (() => void) | null = null;

const advisorySvgCache = createAdvisorySvgCache(
    (path) => invoke<string>('read_svg_file', { path }),
    (image) => invoke('graphics_logo_image', { image }),
    (hasFailed) => {
        drawLateArtwork(hasFailed).catch((error) => console.warn('[CasparCG] The artwork that came late was not drawn', error));
    },
);

/** Only our own template, on both sides: `playout/advisory` may be asked to leave the logo out. */
const usesOwnTemplate = () => advisoryTemplateName(getSettingsSnapshot() as any) === ADVISORY_TEMPLATE;

function setGraphicsMode(mode: GraphicsMode, reason: string) {
    if (mode === graphicsMode) return;
    graphicsMode = mode;
    const message = mode === 'split'
        ? `The station logo has its own layer (${logoPage.layer}).`
        : `One page draws the logo and the rating (layer ${badgePage.layer}): ${reason}`;
    console.info(`[CasparCG] ${message}`);
    invoke('push_diagnostic_log', { level: 'info', scope: 'caspar-playout', message }).catch(() => {});
    // The waiting rows carry lines for the other mode: two logos at the cut, or none.
    forkGraphicsChanged();
}

async function askGraphicsMode() {
    const template = advisoryTemplateName(getSettingsSnapshot() as any);
    const files = template === ADVISORY_TEMPLATE
        ? await invoke<GraphicsTemplates | null>('caspar_graphics_templates').catch(() => null)
        : null;
    return graphicsModeFor(template, files);
}

/**
 * Fork mode: the `CG ADD` of a page is attached to the take on its way or to a row
 * that still waits. The rows behind that one update the page. It goes with its row:
 * one that was dropped from the queue loads nothing.
 */
const isPageScheduled = (page: GraphicsPage) => [forkPendingTakeTag, ...forkWaitingTags].some((tag) => {
    const clip = forkClips.get(tag ?? '');
    return page === logoPage ? clip?.addsLogo : clip?.addsTemplate;
});

/// The page of 32 is being loaded again under a row on air: the mode stays (`reloadComplianceTemplate`).
let isModeHeld = false;
const isModeSettled = () => badgePage.loaded || isModeHeld || isPageScheduled(badgePage);

/**
 * Decides the mode before the page of layer 32 is loaded: the files in the
 * template folder can be older or newer than at the last time. While a page runs
 * there, or is on its way, the mode is the one it was loaded for.
 */
async function settleGraphicsMode(): Promise<void> {
    if (isModeSettled()) return;
    // It may be about to take its logo off layer 30 again.
    await splitConversion;
    const { mode, reason } = await askGraphicsMode();
    if (isModeSettled()) return;
    setGraphicsMode(mode, reason);
}

/**
 * The same for rows whose places in the queue are empty already: they do not wait
 * for the template folder. Another answer than the mode so far queues them again.
 */
function checkGraphicsModeLater(): void {
    void askGraphicsMode().then(({ mode, reason }) => {
        if (!badgePage.loaded) setGraphicsMode(mode, reason);
    });
}

function forkQueueDepth(): number {
    const raw = Number((getSettingsSnapshot() as any).forkQueueDepth);
    if (!Number.isFinite(raw) || raw < 1) return FORK_QUEUE_DEPTH_DEFAULT;
    return Math.min(FORK_QUEUE_DEPTH_MAX, Math.round(raw));
}

function clearForkTimers() {
    if (forkLiveTimer) clearTimeout(forkLiveTimer);
    forkLiveTimer = null;
    if (forkRowRetryTimer) clearTimeout(forkRowRetryTimer);
    forkRowRetryTimer = null;
}

/** A take or play owns the channel from now: the old queue may not claim a cut. */
function fenceForkNaturalCuts() {
    forkWaitingTags = [];
    clearForkTimers();
}

function resetForkState() {
    forkClips.clear();
    forkWaitingTags = [];
    forkOldTags = [];
    forkForegroundTag = null;
    lastClip = null;
    forkOnAirEndsAt = 0;
    forkPendingTakeTag = null;
    forkStartingTag = null;
    forkTakeInWork = null;
    forkRowRetries = 0;
    clearForkTimers();
}

/** Everything that ends up in a row's `QUEUE` and `ONAIR` lines; `style` is `forkStyleKey()`. */
function forkFingerprint(item: PlayoutItem, style = ''): string {
    const hydrated = hydratePlayoutItem(item);
    return JSON.stringify([
        item.path || item.shortPath || '',
        hydrated.trim_in_ms,
        hydrated.trim_out_ms,
        item.complianceRating || 'none',
        item.complianceText || '',
        item.complianceDescriptors || [],
        !!item.tp_flag,
        item.content_type || 'none',
        style,
    ]);
}

/** The design every row's graphics are drawn with, and by which pages. A waiting row carries the one it was queued with. */
async function forkStyleKey(): Promise<string> {
    const settings = getSettingsSnapshot() as any;
    return styleKey(settings, await advisorySvgCache.get(settings));
}
const styleKey = (settings: any, svgs: AdvisorySvgs) => `${graphicsMode} ${advisoryStyleKey(settings, svgs)}`;

/**
 * The artwork for a row that is about to go out. A disk that does not answer holds it for a
 * moment only: it goes with what was read before, and `drawLateArtwork` does the rest. With
 * nothing to show in the place of a file it waits as long as any other payload.
 */
async function artworkForRow(settings: any): Promise<{ svgs: AdvisorySvgs; isLate: boolean }> {
    const soon = await advisorySvgCache.getSoon(settings);
    if (!soon.isLate || !soon.hasGap) return soon;
    await advisorySvgCache.get(settings);
    return advisorySvgCache.getSoon(settings);
}

/**
 * `forkStyleKey()` for the queue behind the clip on air: it is filled with the artwork that
 * there is, and again with the rest (`drawLateArtwork`).
 */
async function forkStyleKeySoon(): Promise<string> {
    const settings = getSettingsSnapshot() as any;
    const { svgs } = await artworkForRow(settings);
    return styleKey(settings, svgs);
}

/** The design changed: queue the waiting rows again with it. The clip on air is not touched. */
export function forkGraphicsChanged(): void {
    scheduleForkSync();
}

function isAssetReleased(item: PlayoutItem): boolean {
    const asset = (item as any).playoutvueId as string | undefined;
    if (!asset) return false;
    const until = forkReleasedAssets.get(asset);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    forkReleasedAssets.delete(asset);
    return false;
}

/**
 * Handoff D4: the row's graphics as `ONAIR` lines, built when the row is
 * queued. The clears run on the item's first frame; the `CG` commands of the
 * graphics pages run right after it, on the engine's own thread, without a
 * round trip through the WebView.
 *
 * Aether is not asked again at the cut, so nothing is awaited between the look at
 * the mode and the pages and the end of this function: attach the lines at once.
 */
async function forkComplianceActions(item: PlayoutItem, tag: string) {
    const settings = getSettingsSnapshot();
    const { svgs, isLate } = await artworkForRow(settings);
    const data = buildAdvisoryCgData(item, settings as any, svgs);
    const mode = graphicsMode;
    const { actions, addsBadge: addsTemplate, addsLogo, clearsLogo } = rowGraphicsActions(
        PROGRAM_CHANNEL,
        pageDraws(mode, data, advisoryTemplateName(settings as any), tag),
        { logo: logoPage.loaded || isPageScheduled(logoPage), badge: badgePage.loaded || isPageScheduled(badgePage) },
    );
    // With its design on the record, `redrawIfBehind` sees what it misses when that is read.
    const style = isLate ? { style: styleKey(settings, svgs) } : {};
    return { actions, record: { mode, addsTemplate, addsLogo, clearsLogo, ...style } };
}

async function attachForkOnair(tag: string, actions: OnairAction[], layer: number = CASPAR_LAYERS.video): Promise<ForkReply[]> {
    const replies = await invoke<ForkReply[]>('caspar_fork_onair', {
        channel: PROGRAM_CHANNEL,
        layer,
        tag,
        actions,
    });
    if (replies.some((reply) => reply.code >= 400)) {
        console.warn(`[CasparCG] ONAIR for ${tag} not attached: the item left the layer.`);
    }
    return replies;
}

/**
 * Take recipe (`PLAYOUT-FORK.md` §8.2): drop the queue, load the row tagged
 * into the background, attach its graphics, then `PLAY 1-10`. The graphics
 * run on the take's first frame; until then the old item stays on air.
 */
async function forkTake(
    item: PlayoutItem,
    resumeSeekMs: number,
    isStale: () => boolean,
    hold: TakeHold,
): Promise<ForkClipRecord | null> {
    holdQueue(hold, TAKE_HOLDS_QUEUE_MS);
    fenceForkNaturalCuts();
    const clip = await prepareForkClip(hydratePlayoutItem(item), 'take', resumeSeekMs);
    // Before the queue is touched. When the row needs it again, it does not wait a second time.
    await artworkForRow(getSettingsSnapshot());
    await letStopClearFirst();
    if (isStale()) return null;
    // A tag that the engine has or had: its `onair` would pass for the one of this take.
    const isKnown = (used: string) => used === forkForegroundTag || forkClips.has(used) || forkOldTags.includes(used);
    let tag: string;
    do {
        forkTakeCounter += 1;
        tag = takeTag(item.id, isKnown(item.id) ? item.id : forkForegroundTag, forkTakeCounter);
    } while (isKnown(tag));
    await settleGraphicsMode();
    if (isStale()) return null;

    // Each command from here to `PLAY` has a time limit of its own.
    holdQueue(hold, null);
    fenceForkNaturalCuts();
    // A take that this one replaces may never reach its first frame, and so not load its pages.
    forkPendingTakeTag = null;
    await invoke<ForkReply>('caspar_fork_queue_clear', {
        channel: PROGRAM_CHANNEL,
        layer: CASPAR_LAYERS.video,
        after: null,
        expect: null,
    });
    if (isStale()) return null;
    const loaded = await dispatchForkItem('loadbg', PROGRAM_CHANNEL, CASPAR_LAYERS.video, clip, tag);
    if (loaded.code >= 400) {
        throw new Error(`LOADBG of ${describeForkItem(item)} refused: ${loaded.body}`);
    }
    if (isStale()) return null;
    // No live row can come from here on: it is older than this take, or this take is over.
    const live = liveLayer.last();
    // A Live button on its way is newer than a take that came by itself, also one that began after it was pressed.
    const isLast = hold.order === liveOrders && !(hold.isAutomatic && liveOnItsWay === liveOrders);
    const clearsLive = !!live && !(hold.isAutomatic && live.by === 'button') && isLast && liveLayer.nextTurn();
    const extra: OnairAction[] = clearsLive
        ? [{ kind: 'command', cmd: `CLEAR ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.live}` }]
        : [];
    // On the same frame. Also when nothing is up any more, and the sound is not back yet.
    if (liveSound.isOff() && (clearsLive || (!liveLayer.last() && isLast))) extra.push(...clipBackLines().map(asAction));
    const graphics = await forkComplianceActions(item, tag);
    await attachForkOnair(tag, [...extra, ...graphics.actions]);
    // A newer take clears this background before it loads its own.
    if (isStale()) return null;

    const record: ForkClipRecord = { ...clip, rowId: item.id, item, tag, fingerprint: forkFingerprint(item), clearsLive, ...graphics.record };
    forkClips.set(tag, record);
    forkPendingTakeTag = forkStartingTag = tag;
    forkTakeTakenAt = Infinity;
    isOldReportPossible = true;
    setTimeout(() => { if (forkPendingTakeTag === tag) isOldReportPossible = false; }, OLD_REPORT_MS);
    // Its report can be lost.
    if (clearsLive) setTimeout(() => { if (forkPendingTakeTag === tag) void isLiveUp(); }, LIVE_WAITS_FOR_TAKE_MS);
    // At once: another take of the same row needs another tag.
    const before = forkForegroundTag;
    forkForegroundTag = tag;
    try {
        await sendRawCommand(`PLAY ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.video}`);
    } catch (error) {
        if (forkForegroundTag === tag) forkForegroundTag = before;
        throw error;
    } finally {
        if (forkPendingTakeTag === tag) forkTakeTakenAt = Date.now();
    }
    // A take or a live row that came meanwhile has the channel.
    return isStale() ? null : record;
}

const describeForkItem = (item: PlayoutItem) => item.filename || item.id;

/** The newest take on its way to `PLAY`, by its `playToken`. Until then the queue is its own: a
 *  sync that took one of the row on air for the clip before it would put its own rows in the place
 *  of the take. One whose file hangs lets the queue go after a while, until it talks to the engine. */
interface TakeHold {
    token: number;
    isOver: boolean;
    timer?: ReturnType<typeof setTimeout>;
    /** It waits for the engine to be connected. */
    isConnecting?: boolean;
    /** The row on air ended meanwhile. It counts only if the take does not get there. */
    ended?: EngineEvent;
    hasFailed?: boolean;
    endsRundown?: boolean;
    /** It came by itself. The source of the Live button stays up over it. */
    isAutomatic?: boolean;
    /** `liveOrders` as it began. The source of a Live button that was pressed later stays. */
    order: number;
}
let forkTakeInWork: TakeHold | null = null;
/** From the click to `PLAY`: the channel belongs to the operator's take, and nothing else moves on. */
const isTakeOnItsWay = () => forkTakeInWork?.token === playToken;
/** Longer than a take waits for its artwork. */
const TAKE_HOLDS_QUEUE_MS = 3_000;
let isSyncHeldBack = false;
function holdsBackSync(): boolean {
    if (!forkTakeInWork || forkTakeInWork.isOver || forkTakeInWork.token !== playToken) return false;
    isSyncHeldBack = true;
    return true;
}
function runHeldSync() {
    if (!isSyncHeldBack) return;
    isSyncHeldBack = false;
    scheduleForkSync();
}
function holdQueue(hold: TakeHold, limitMs: number | null) {
    clearTimeout(hold.timer);
    hold.isOver = false;
    if (limitMs === null) return;
    hold.timer = setTimeout(() => {
        hold.isOver = true;
        runHeldSync();
        if (hold.ended && hold.token === playToken) giveUpRetake(hold.ended);
    }, limitMs);
}
/** The row on air was taken again, its file does not come, and it has ended: the rundown goes on. */
function giveUpRetake(ended: EngineEvent) {
    if (tagBase(ended.tag) !== currentKey) return;
    playToken += 1;
    void followEngine(ended);
}
/** The source with this tag has had its first frame. */
async function isLiveSeen(tag: string): Promise<boolean> {
    const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.live });
    return info?.foreground?.tag === tag && info.foreground.starting === false;
}
/** What was asked for last for a live row, by Aether or by the operator, and whether that was drawn, or waits at the engine. */
let liveRowAsk: { item: PlayoutItem; tag: string | null; isDrawn?: boolean } | null = null;
/** What the operator asked for before the engine had the source of the row: the row starts with that. */
let liveRowEarly: { item: PlayoutItem; token: number } | null = null;
const liveRowToCome = (): PlayoutItem | null => {
    const row = isForkMode() && !liveSound.tag() && currentKey ? findLiveItemById(currentKey) : null;
    return row?.type === 'live' ? row : null;
};
/** What the engine was given last for the first frame of a source. */
let liveRowLines: { item: PlayoutItem; tag: string } | null = null;
/** Asked for the live row that is up or opens, and not drawn yet: a redraw may not take what it finds drawn for it. */
const liveRowWaiting = (): PlayoutItem | null =>
    (liveRowAsk?.tag && !liveRowAsk.isDrawn && liveRowAsk.tag === liveSound.tag() ? liveRowAsk.item : null);
/**
 * The rating of a live row goes on with the first frame of its source, or now if that is up: until
 * then the clip under it is seen, with its own. A live row on air without its rating is worse than one
 * that has it too early: what the engine does not take for sure is drawn now.
 */
async function drawLiveRow(item: PlayoutItem, tag: string | null): Promise<void> {
    const ask: NonNullable<typeof liveRowAsk> = liveRowAsk = { item, tag };
    try {
        const isReady = arePagesLoaded();
        if (tag && isReady) {
            const lines = await forkComplianceActions(item, tag).catch(() => null);
            // Something newer was asked for while a logo was read.
            if (liveSound.tag() !== tag || liveRowAsk !== ask) return;
            lastAppliedComplianceItem = item;
            ask.isDrawn = true;
            liveRowLines = { item, tag };
            graphicsOrders += 1;
            graphicsWanted = true;
            const replies = lines && await attachForkOnair(tag, lines.actions, CASPAR_LAYERS.live).catch(() => null);
            const isTaken = replies?.every(({ code }) => code < 400);
            // The engine says yes to a line for a page that is not there any more, and it draws nothing.
            if (isTaken && !await isPageGone()) return;
            // It has gone already, and the clip under it is seen.
            if (replies && !isTaken && await probeLayerOccupancy(CASPAR_LAYERS.live) === 'empty') return;
            // The operator corrected or cleared it meanwhile.
            const now = lastAppliedComplianceItem as PlayoutItem | null;
            if (liveSound.tag() !== tag || !now || (now !== item && now.id === item.id)) return;
        }
        await casparPlayoutService.applyComplianceForItem?.(item, tag ?? undefined);
        // What waited for the first frame before the page was loaded again finds a page now: this comes behind it.
        if (tag && !isReady && arePagesLoaded() && liveSound.opening() === tag && liveRowAsk === ask && lastAppliedComplianceItem === item) await drawLiveRow(item, tag);
    } catch (error) {
        // The source is up: the row is on air, and its time runs.
        forkFault(`The rating of the live row ${describeForkItem(item)} could not be drawn: ${String((error as any)?.message || error)}`, 'error');
    }
}
/** The engine has lost a page that should be there. */
async function isPageGone(): Promise<boolean> {
    const pages = graphicsMode === 'split' ? [badgePage, logoPage] : [badgePage];
    const there = await Promise.all(pages.map((page) => probeLayerOccupancy(page.layer).catch(() => 'unknown')));
    return there.includes('empty');
}
/** Until the source of a live row opens: the clip under it has its own rating, and the fallback none. */
async function ratingUntilLiveOpens(): Promise<(isWanted: () => boolean) => Promise<void>> {
    if (lastAppliedComplianceItem?.type === 'live') return ratingUnderLive();
    if (!await fallbackOnAir()) return async () => {};
    return async (isWanted) => { if (isWanted()) await drawGraphics(idleStationIdItem()); };
}
const RATING_IS_DRAWN_MS = 400;
/**
 * A live row draws its rating, also when a take over it or the Live button takes its place on the
 * screen. For when it is off, and the clip under it is seen: finds that clip, and answers how to draw its own.
 */
async function ratingUnderLive(): Promise<(isWanted: () => boolean) => Promise<void>> {
    const drawn = lastAppliedComplianceItem;
    if (!isForkMode() || drawn?.type !== 'live') return async () => {};
    const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video }).catch(() => null);
    const tag = info?.foreground?.tag;
    const rowId = tag && !isFallbackTag(tag) ? tagBase(tag) : null;
    const item = rowId
        ? findLiveItemById(rowId) ?? queuedItems.find((it) => queueKey(it) === rowId) ?? forkClips.get(tag!)?.item
        : info ? idleStationIdItem() : undefined;
    return async (isWanted) => {
        if (!item || lastAppliedComplianceItem !== drawn || !isWanted()) return;
        // The logo may come from a slow share.
        await Promise.race([drawGraphics(item), wait(RATING_IS_DRAWN_MS)]);
    };
}
/**
 * A take failed over a live row, and the Live button took that row off: the clip under it is on air
 * again, and the rundown goes on from there. Not if it has ended, or its row is not there any more.
 */
async function goOnFromClipUnderLive(isWanted: () => boolean): Promise<void> {
    if (!isForkMode() || (forkForegroundTag && tagBase(forkForegroundTag) === currentKey)) return;
    const token = playToken;
    const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video }).catch(() => null);
    const tag = info?.foreground?.tag;
    if (!tag || token !== playToken || !isWanted() || liveLayer.last() || lastClip?.tag !== tag || lastClip.ended) return;
    if (tagBase(tag) === currentKey || !queueContainsKey(queuedItems, tagBase(tag))) return;
    await adoptForkOnAir();
    // It ended meanwhile, with nothing behind it.
    if (lastClip?.ended && lastClip.tag === tag && token === playToken && isWanted()) await goOnAfter(lastClip.ended);
}
/** Asks the engine, unless it is known that nothing is there. */
async function isLiveUp(): Promise<boolean> {
    if (!liveLayer.last()) return false;
    for (;;) {
        const turn = liveLayer.nextTurn();
        if (await probeLayerOccupancy(CASPAR_LAYERS.live) !== 'empty') return true;
        if (!liveLayer.isJustPlayed()) {
            liveLayer.isSeenEmpty(turn);
            return false;
        }
        await wait(JUST_PLAYED_MS);
    }
}
/** Under the Live button the rundown waits: `followEngine` goes on with the way back. */
let waitsForWayBack: { token: number; before: string | null; ended?: EngineEvent } | null = null;
/** The Live button with this number in `liveOrders` has no source yet. */
let liveOnItsWay = 0;
/**
 * A take did not get there. The engine still plays the row before it, or went on by itself:
 * follow it, and queue behind it again. If that row ended with nothing behind it, or a live source
 * was taken off with nothing under it, take the next.
 * `before` is the row it goes on after. '' : back from the Live button, and that row is not known.
 */
async function followEngine(ended?: EngineEvent, before = forkForegroundTag): Promise<void> {
    if (!isForkMode() || !isCasparConnected.value) return;
    const token = playToken;
    const live = liveLayer.last();
    // The live row before it is still up: the clip under it has nothing to say.
    if (await isLiveUp() && live?.by === 'row') {
        // A take that did not get so far may have drawn its rating.
        if (token === playToken && live.item) await drawLiveRow(findLiveItemById(live.item.id) ?? live.item, liveSound.tag());
        return;
    }
    if (token !== playToken) return;
    const isFollowed = await adoptForkOnAir().catch((error) => {
        console.warn('[CasparCG] The row on air was not picked up again', error);
        return false;
    });
    if (token !== playToken) return;
    const isUnderLive = () => {
        if (!liveLayer.last() && liveOnItsWay !== liveOrders) return false;
        // A second take that failed over the fallback: still the row before the first one.
        if (!ended && isFallbackTag(before) && waitsForWayBack) waitsForWayBack.token = token;
        else waitsForWayBack = { token, before, ended };
        return true;
    };
    if (isFollowed) {
        // It ended with nothing behind it, and its last frame stays up. On the way back it may be from before other live rows.
        if (!lastClip?.ended || lastClip.tag !== forkForegroundTag || before === '') return;
        ended = lastClip.ended;
        if (!isUnderLive()) await goOnAfter(ended);
        return;
    }
    if (isFallbackTag(forkForegroundTag)) drawFallbackGraphics();
    if (isOffAir || isUnderLive()) return;
    // Only the engine knows that: a clip that is not in the rundown any more plays on, and an answer can be lost.
    if (!isFallbackTag(forkForegroundTag)) {
        waitsForEnd = token;
        if (await probeLayerOccupancy(CASPAR_LAYERS.video) !== 'empty') {
            if (!await isLastClipOver()) return;
            ended ??= lastClip?.ended;
        }
    }
    if (token !== playToken || isUnderLive()) return;
    // The row before it is gone, and the report of its end is still on its way.
    if (before && !isFallbackTag(before)) ended ??= { seq: 0, kind: 'ended', tag: before, frame: 0, timeMs: 0, reason: 'ended' };
    if (ended) {
        await goOnAfter(ended);
    } else if (!isFallbackTag(forkForegroundTag)) {
        searchToken = token;
        await advanceNext(false);
    }
}
/** Without a fallback the last frame of a clip that ended stays up. */
async function isLastClipOver(): Promise<boolean> {
    if (!lastClip?.ended) return false;
    const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video }).catch(() => null);
    return !!info?.foreground && info.foreground.tag === lastClip?.tag && !!lastClip.ended;
}
/** The next row after a clip that ended. If its row was deleted meanwhile: after the one that failed. */
async function goOnAfter({ tag }: EngineEvent): Promise<void> {
    const token = playToken;
    // A refill in flight may still queue the next row, as in `onForkEnded`.
    await forkSyncIdle;
    if (token !== playToken || forkWaitingTags.length > 0) return;
    if (queueContainsKey(queuedItems, tagBase(tag))) claimCurrentKey(tagBase(tag));
    await advanceNext(true, currentKey);
}
/** A take that is part of a longer one (`play`) shares its hold. */
async function whileTaking<T>(token: number, take: (hold: TakeHold) => Promise<T>, order = liveOrders): Promise<T> {
    if (forkTakeInWork?.token === token) return take(forkTakeInWork);
    const mine: TakeHold = forkTakeInWork = { token, order, isOver: false };
    holdQueue(mine, TAKE_HOLDS_QUEUE_MS);
    try {
        return await take(mine);
    } finally {
        clearTimeout(mine.timer);
        if (forkTakeInWork === mine) {
            forkTakeInWork = null;
            runHeldSync();
            if (mine.endsRundown && token === playToken) await endRundown();
            else if (mine.hasFailed && token === playToken) await followEngine(mine.ended);
        }
    }
}

/** Longer than a clip needs for its first frame. */
const LIVE_WAITS_FOR_TAKE_MS = 1_000;
/**
 * Before a live source goes up on layer 20. A clip that was taken a moment ago clears that layer
 * and draws its graphics on its first frame: that has to be behind us. The rows that wait behind
 * the clip must not cut in under the live source either, with their ratings.
 */
async function clearTheWayForLive(isStale: () => boolean): Promise<void> {
    fenceForkNaturalCuts();
    await invoke<ForkReply>('caspar_fork_queue_clear', {
        channel: PROGRAM_CHANNEL,
        layer: CASPAR_LAYERS.video,
        after: null,
        expect: null,
    }).catch((error) => console.warn('[CasparCG] QUEUE CLEAR before a live row failed', error));
    await untilTakeIsOnAir(isStale);
    if (isStale()) return;
    // What the engine still tells about it belongs to a row that is over.
    forkPendingTakeTag = null;
}
/**
 * The live source is up, and a clip that was taken before it still waited for its first frame. If
 * it comes now, it takes the source off: it goes, and nobody sees it. If it came meanwhile, or the
 * engine went on without it, its rating may be drawn over the one of the live row.
 */
async function dropTakeUnderLive(token: number): Promise<void> {
    isLiveRatingLost = true;
    if (!forkStartingTag || !await isTakeStarting() || token !== playToken) return;
    forkStartingTag = null;
    await sendRawCommand(`CLEAR ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.video}`);
}
async function untilTakeIsOnAir(isStale: () => boolean, isOneComing = () => false): Promise<void> {
    const until = Date.now() + LIVE_WAITS_FOR_TAKE_MS;
    for (let turn = 0; (forkStartingTag || isOneComing()) && !isStale() && Date.now() < until; turn += 1) {
        if (forkStartingTag && turn % 5 === 0) await Promise.race([isTakeStarting(), wait(until - Date.now())]);
        else await wait(10);
    }
}
/**
 * Asks the engine about the take in `forkStartingTag`, and forgets it if it is not on its way any
 * more: its report can be lost, and one that never shows a frame gets none (`PLAYOUT-FORK.md` §3.5).
 */
async function isTakeStarting(): Promise<boolean> {
    const tag = forkStartingTag;
    const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video }).catch(() => null);
    if (!info || !tag) return false;
    const isStarting = info.foreground?.tag === tag ? info.foreground.starting : info.waiting.some((item) => item.tag === tag);
    if (!isStarting && forkStartingTag === tag) forkStartingTag = null;
    return isStarting;
}

/** forkTake with dispatchPlayWithRetry's policy for transient failures. */
async function forkTakeWithRetry(item: PlayoutItem, resumeSeekMs: number, isStale: () => boolean, hold: TakeHold) {
    let lastError: unknown;
    for (let attempt = 1; attempt <= DISPATCH_RETRY_ATTEMPTS; attempt++) {
        try {
            return await forkTake(item, resumeSeekMs, isStale, hold);
        } catch (error) {
            lastError = error;
            if (isHardDispatchError(error) || attempt === DISPATCH_RETRY_ATTEMPTS || isStale()) throw error;
            console.warn(`[CasparCG] fork take attempt ${attempt}/${DISPATCH_RETRY_ATTEMPTS} failed, retrying:`, error);
            await new Promise((resolve) => setTimeout(resolve, DISPATCH_RETRY_DELAY_MS));
            // A newer take has its own rows waiting by now: `forkTake` would forget them.
            if (isStale()) return null;
        }
    }
    throw lastError;
}

function flagForkRowError(item: PlayoutItem, why: string) {
    console.warn(`[CasparCG] ${why}`);
    invoke('push_diagnostic_log', { level: 'error', scope: 'caspar-playout', message: why }).catch(() => {});
    try {
        if (item.ingestorStatus !== 'missing') useRundownStore().updateItem(item.id, { ingestorStatus: 'error' });
    } catch (storeError) {
        console.warn('[CasparCG] Could not flag un-queued row', storeError);
    }
    emit('playout://preload-failed', { itemId: item.id, filename: item.filename ?? null }).catch(() => {});
}

/** Refill the wait queue behind the on-air item. Serialized; coalesces bursts of edits. */
function scheduleForkSync(): void {
    if (!isForkMode()) return;
    forkSyncDirty = true;
    if (forkSyncRunning) return;
    forkSyncRunning = true;
    forkSyncIdle = (async () => {
        try {
            while (forkSyncDirty) {
                forkSyncDirty = false;
                await runForkSync();
            }
        } catch (error) {
            console.warn('[CasparCG] Fork queue sync failed', error);
        } finally {
            forkSyncRunning = false;
        }
    })();
}

async function runForkSync(): Promise<void> {
    if (holdsBackSync()) return;
    if (!isForkMode() || !isCasparPlaying.value || !currentKey || !forkForegroundTag) return;
    // A live row or a take not sent yet: nothing to queue behind.
    if (tagBase(forkForegroundTag) !== currentKey) return;
    const onAirTag = forkForegroundTag;
    const token = playToken;
    const isStale = () => token !== playToken || forkForegroundTag !== onAirTag || !isForkMode() || holdsBackSync();
    const style = await forkStyleKeySoon();
    if (isStale()) return;

    const currentIndex = queuedItems.findIndex((it) => queueKey(it) === currentKey);
    if (currentIndex < 0) return;

    const rows: PlayoutItem[] = [];
    let blockedBy: PlayoutItem | null = null;
    for (let i = currentIndex + 1; i < queuedItems.length && rows.length < forkQueueDepth(); i += 1) {
        const item = findLiveItemById(queueKey(queuedItems[i]!)) ?? queuedItems[i]!;
        // A live row is taken explicitly when the clip before it ends.
        if (item.type !== 'video') break;
        // Skipped, as a natural advance skips it.
        if (item.ingestorStatus === 'error' || isAssetReleased(item)) continue;
        if (!item.path || item.ingestorStatus !== 'ready') {
            blockedBy = item;
            break;
        }
        rows.push(item);
    }

    const desired = rows.map((row) => ({ id: row.id, fingerprint: forkFingerprint(row, style) }));
    const next = forkClips.get(forkWaitingTags[0] ?? '');
    if (next && next.rowId === rows[0]?.id && forkOnAirEndsAt > 0 && forkOnAirEndsAt - Date.now() < FORK_DESIGN_GUARD_MS
        && next.mode === graphicsMode
        && next.fingerprint === forkFingerprint(rows[0], next.style)) {
        // Only the design differs. It gets the new one on air (`redrawIfBehind`).
        desired[0]!.fingerprint = next.fingerprint;
    }
    const known = new Map<string, string>([...forkClips].map(([tag, clip]) => [tag, clip.fingerprint]));
    const channel = PROGRAM_CHANNEL;
    const layer = CASPAR_LAYERS.video;

    const prepared = new Map<number, ForkClip>();
    let modeIsAsked = false;
    const prepareRow = async (index: number): Promise<ForkClip | null> => {
        const row = rows[index]!;
        try {
            return await prepareForkClip(hydratePlayoutItem(row), 'queue');
        } catch (error) {
            flagForkRowError(row, `Queue of ${describeForkItem(row)} failed: ${String((error as any)?.message || error)}`);
            return null;
        }
    };

    const result = await syncForkQueue(onAirTag, desired, known, {
        prepare: async (index) => {
            // Now, while the rows still wait: a template folder that does not answer
            // must not leave the queue empty before a cut.
            await settleGraphicsMode();
            modeIsAsked = true;
            const ready = await prepareRow(index);
            if (ready) prepared.set(index, ready);
            return !!ready;
        },
        queueInfo: async () => {
            const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel, layer });
            return info ? { foregroundTag: info.foreground?.tag ?? '', waiting: info.waiting.map((w) => w.tag) } : null;
        },
        clear: async (kept, expect) => {
            const reply = await invoke<ForkReply>('caspar_fork_queue_clear', {
                channel,
                layer,
                after: kept.length > 0 ? kept[kept.length - 1] : null,
                expect,
            });
            if (reply.code < 400) forkWaitingTags = [...kept];
            return reply.code;
        },
        queue: async (index, tag, expect) => {
            const row = rows[index]!;
            const clip = prepared.get(index) ?? await prepareRow(index);
            prepared.delete(index);
            if (!clip) return 422;
            if (!modeIsAsked && !isModeSettled()) checkGraphicsModeLater();
            modeIsAsked = true;
            if (isStale()) return 409;
            const reply = await dispatchForkItem('queue', channel, layer, clip, tag, { auto: true, expect });
            if (reply.code >= 400) {
                if (reply.code !== 409) flagForkRowError(row, `QUEUE of ${describeForkItem(row)} refused: ${reply.body}`);
                return reply.code;
            }
            const record: ForkClipRecord = { ...clip, rowId: row.id, item: row, tag, fingerprint: desired[index]!.fingerprint, style, addsTemplate: false };
            forkClips.set(tag, record);
            forkWaitingTags = [...forkWaitingTags, tag];
            const graphics = await forkComplianceActions(row, tag);
            Object.assign(record, graphics.record);
            await attachForkOnair(tag, graphics.actions);
            return reply.code;
        },
        isStale,
    });

    if (result.status === 'ok') {
        forkWaitingTags = result.tags;
        pruneForkClips();
    } else if (result.status === 'failed' && result.failedIndex !== undefined) {
        // The failed row is flagged now and skipped by the next pass.
        forkSyncDirty = true;
    } else if (result.status === 'conflict') {
        console.warn('[CasparCG] Fork queue refill kept conflicting with cuts; retrying on the next event.');
    }

    if (blockedBy && !isStale()) {
        const row = blockedBy;
        if (forkRowRetries < FORK_ROW_MAX_RETRIES) {
            forkRowRetries += 1;
            if (forkRowRetryTimer) clearTimeout(forkRowRetryTimer);
            forkRowRetryTimer = setTimeout(() => {
                forkRowRetryTimer = null;
                scheduleForkSync();
            }, FORK_ROW_RETRY_MS);
        } else {
            forkRowRetries = 0;
            flagForkRowError(row, `Queue of ${describeForkItem(row)} gave up: path or ingestor status not ready after retries`);
            forkSyncDirty = true;
        }
    } else if (!blockedBy) {
        forkRowRetries = 0;
    }
}

/** Forget clips that are neither on air nor waiting. */
function pruneForkClips() {
    const live = new Set([forkForegroundTag, forkPendingTakeTag, ...forkWaitingTags]);
    for (const tag of forkClips.keys()) {
        if (!live.has(tag)) forkClips.delete(tag);
    }
}

function forkFault(message: string, level: 'warn' | 'error' = 'warn') {
    console.warn(`[CasparCG] ${message}`);
    invoke('push_diagnostic_log', { level, scope: 'caspar-playout', message }).catch(() => {});
    recordFrontendFault('caspar-playout', message);
}

/** The engine reports in order, so this can only be true until the take is on air. Its own tag is new. */
function isFromBeforeTake({ tag, timeMs }: EngineEvent): boolean {
    if (!forkPendingTakeTag || tag === forkPendingTakeTag || !isOldReportPossible) return false;
    return timeMs > 0 && timeMs < forkTakeTakenAt;
}

function handleEngineEvent(event: EngineEvent) {
    if (!isForkMode() || !event) return;
    switch (event.kind) {
        case 'onair':
            if (event.tag === forkStartingTag) forkStartingTag = null;
            if (isFromBeforeTake(event)) {
                console.info(`[CasparCG] onair ${event.tag} ignored: from before the take of ${forkPendingTakeTag}.`);
                break;
            }
            onForkOnAir(event);
            break;
        case 'ended':
            onForkEnded(event);
            break;
        case 'stalled':
            forkFault(`CasparCG reported ${event.tag || 'the on-air item'} stalled (${event.reason}) at frame ${event.frame}.`);
            break;
        case 'actionfailed':
            onForkActionFailed(event);
            break;
        default:
            break;
    }
}

/**
 * AE-4: the engine put its fallback on air: the slate (`fallback`) or a filler
 * (`fallback:<n>`, one event per filler). On the way in, fillers carry no
 * rating: the advisory goes to logo only and the TP / rating layers clear. If
 * the rundown's last row was on air, this is the end of the rundown (F1).
 */
function onForkFallbackOnAir(event: EngineEvent) {
    // Under a live source nobody sees it. The graphics are those of the live row.
    if (isOnAirLiveSource() && liveLayer.source.value) return void clipEndedUnderLive();
    const wasOnFallback = isFallbackTag(forkForegroundTag);
    // With a take on its way, the current row is the one that comes, not the one that ended.
    const endedRow = !wasOnFallback && !forkPendingTakeTag && !isTakeOnItsWay() && isCasparPlaying.value ? currentKey : null;
    forkForegroundTag = event.tag;
    forkWaitingTags = [];
    const previous = fallbackHealth.onAir;
    fallbackHealth.onAir = {
        since: wasOnFallback && previous ? previous.since : Date.now(),
        file: event.file ?? null,
        reason: event.reason,
        count: wasOnFallback && previous ? previous.count + 1 : 1,
    };
    if (wasOnFallback) return;

    // The end of the rundown: nothing playable follows the row that ended
    // (rows flagged `error` are skipped, so a flagged last row counts as the end).
    const endedIndex = endedRow ? queuedItems.findIndex((it) => queueKey(it) === endedRow) : -1;
    const lastRow = endedIndex >= 0 && !queuedItems.slice(endedIndex + 1).some((it) => {
        const live = findLiveItemById(queueKey(it)) ?? it;
        return live.ingestorStatus !== 'error';
    }) ? endedRow : null;
    const settings = getSettingsSnapshot() as any;
    const endOfRundown = fallbackHealth.rundownFinished || (!!endedRow && endedRow === lastRow);
    const what = fallbackHealth.mode === 'list' ? 'Fillers' : 'Fallback clip';
    if (endOfRundown && settings.forkFillOnDry !== false) {
        invoke('push_diagnostic_log', { level: 'info', scope: 'caspar-playout', message: `${what} on air: the rundown finished.` }).catch(() => {});
    } else {
        forkFault(`${what} on air (${event.reason}): no queued item was ready.`, 'error');
    }
    // A take on its way brings its own graphics on its first frame.
    if (!forkPendingTakeTag) drawFallbackGraphics();
    // F1: the last row is off air; finish the rundown without clearing layer 10.
    if (endedRow && endedRow === lastRow) {
        advanceNext(true, endedRow).catch((error) => console.error('[CasparCG] end of rundown on the fallback failed', error));
    }
}

function drawFallbackGraphics() {
    // A live row over it has its own badge. A source whose row is not known, such as the one of the button, has none.
    const live = liveLayer.last();
    const row = live?.by === 'row' && live.item ? findLiveItemById(live.item.id) ?? live.item : undefined;
    if (!row) isLiveRatingLost = true;
    casparPlayoutService.applyComplianceForItem?.(row ?? idleStationIdItem())?.catch?.((error: any) => {
        console.warn('[CasparCG] Drawing the graphics for the fallback failed', error);
    });
}

function fallbackIsOver() {
    fallbackHealth.onAir = null;
    resolveFrontendFaults('caspar-playout', (m) => / on air \(.+\): no queued item was ready\.$/.test(m));
}

/** The fallback, if that is what the engine shows. Its report can still be on its way. */
async function fallbackOnAir(): Promise<EngineEvent | null> {
    const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video }).catch(() => null);
    const tag = info?.foreground?.tag;
    if (!info || !tag || !isFallbackTag(tag)) return null;
    return { seq: 0, kind: 'onair', tag, frame: 0, timeMs: 0, reason: 'ended', file: info.fallback.current ?? undefined };
}

/** The clip under a live row ended. While the source has not opened the fallback is seen, without the rating of that clip. */
async function clipEndedUnderLive(): Promise<void> {
    const [live, tag] = [liveLayer.source.value, liveSound.tag()];
    if (live?.by !== 'row' || !live.item || !tag || !arePagesLoaded() || await isLiveSeen(tag).catch(() => true)) return;
    if (liveSound.tag() !== tag) return;
    const drawn = lastAppliedComplianceItem;
    // The operator clears it at this moment.
    if (!drawn) return;
    await drawGraphics(idleStationIdItem());
    // Its first frame may have come meanwhile. Also with another take on its way: until that is seen the row is on air.
    // What the operator corrected or cleared meanwhile stays so.
    const now = lastAppliedComplianceItem;
    if (liveSound.tag() === tag && now) await drawLiveRow(liveRowAsk?.item.id === live.item.id ? liveRowAsk.item : live.item, tag);
}

/** The source of a live row was refused, and its rating is drawn: the fallback, if that is what is seen, has none. */
async function showFallbackInsteadOfLive(token: number): Promise<void> {
    const event = await fallbackOnAir();
    if (token !== playToken || !event) return;
    if (isFallbackTag(forkForegroundTag)) drawFallbackGraphics();
    else onForkFallbackOnAir(event);
}

/**
 * The row's own `ONAIR` lines drew its graphics on its first frame. Draw them again if they carried an
 * older design or were made for the other mode, or if a command of ours for the row before it may have
 * reached the engine after the cut.
 */
async function redrawIfBehind(tag: string, record: ForkClipRecord, item: PlayoutItem): Promise<void> {
    const drawnOver = Date.now() - advisoryDrawnAt < LATE_CUT_REPORT_MS;
    const style = await forkStyleKey();
    const otherMode = record.mode !== undefined && record.mode !== graphicsMode;
    if (!drawnOver && !otherMode && (record.style === undefined || record.style === style)) return;
    const settings = getSettingsSnapshot() as any;
    const data = buildAdvisoryCgData(item, settings, await advisorySvgCache.get(settings));
    // Nothing is awaited from here to the command: a take or a STOP meanwhile owns the graphics.
    if (forkForegroundTag !== tag || currentKey !== record.rowId || !isForkMode()) return;
    record.style = style;
    if (otherMode) {
        // Two logos on air, or none. Whatever is missing is loaded, whatever is too much is cleared.
        record.mode = graphicsMode;
        await drawGraphics(item, tag);
        return;
    }
    await Promise.all(pageDraws(graphicsMode, data, advisoryTemplateName(settings), tag).map(async (draw) => {
        // Being loaded again right now: `drawGraphics` ends on this row itself.
        if (!pageOf(draw).loaded) return;
        await invoke('caspar_cg_update', { channel: PROGRAM_CHANNEL, layer: draw.layer, data: draw.data });
    }));
}

function onForkOnAir(event: EngineEvent) {
    const tag = event.tag;
    if (!tag) return;
    if (isFallbackTag(tag)) {
        onForkFallbackOnAir(event);
        return;
    }

    const rowId = tagBase(tag);
    let natural = false;
    searchToken = null;
    if (tag === forkPendingTakeTag) {
        forkPendingTakeTag = null;
        lastClip = { tag };
        const { clearsLive } = forkClips.get(tag) ?? {};
        // Late, or its frame came after a newer source and took that off.
        if (clearsLive && !liveLayer.isCleared(clearsLive)) void isLiveUp();
        // A newer take or a stop superseded this one.
        if (currentKey !== rowId) return;
    } else {
        const at = forkWaitingTags.indexOf(tag);
        if (at === -1) {
            console.info(`[CasparCG] onair ${tag} ignored: not a take or a queued row of this rundown.`);
            return;
        }
        forkWaitingTags = forkWaitingTags.slice(at + 1);
        lastClip = { tag };
        natural = true;
    }
    forkForegroundTag = tag;
    isOffAir = false;
    waitsForWayBack = null;
    // A row of ours is on air: the fillers / slate are over.
    fallbackIsOver();
    fallbackHealth.rundownFinished = false;

    if (natural) {
        // The cut belongs to the engine; everything that belonged to the
        // outgoing item is obsolete.
        playToken += 1;
        if (currentKey) activeGuard.delete(currentKey);
        claimCurrentKey(rowId);
        playStartTime.value = Date.now();
        onAdvanceCallback?.(rowId);
    }

    const record = forkClips.get(tag);
    const item = findLiveItemById(rowId) ?? queuedItems.find((it) => queueKey(it) === rowId) ?? null;
    if (item) lastAppliedComplianceItem = item;
    graphicsWanted = true;
    if (record?.addsTemplate) badgePage.loaded = true;
    if (record?.addsLogo) logoPageIsNew();
    if (record?.clearsLogo) forgetPage(logoPage);

    isCasparPlaying.value = true;
    consecutiveSkips = 0;
    const offsetMs = resumeOffsetFor(rowId);
    const durationMs = record?.durationMs ?? 0;
    forkOnAirEndsAt = durationMs > 0 ? Date.now() + durationMs : 0;
    updateDisplayedTime(offsetMs);
    currentCasparDurationMs.value = durationMs + offsetMs;
    useRundownStore().startPlaybackProgressTimer(rowId, durationMs + offsetMs, Date.now() - offsetMs);
    if (record) {
        // The clock only: in fork mode Rust does not infer the end of the clip.
        invoke('caspar_register_playback', {
            uuid: rowId,
            durationMs,
            expectedOutPointMs: durationMs,
            currentPath: record.path,
            nextPath: null,
            trimInMs: record.trimInMs,
            playGeneration: playToken,
            isAdopted: true,
            elapsedMs: record.trimInMs,
        }).catch((error: any) => console.warn('[CasparCG] Failed to register the on-air clock', error));
    }
    if (record && item) {
        redrawIfBehind(tag, record, item).catch((error) => console.warn('[CasparCG] Could not draw the new design', error));
    }
    pushCheckpoint(natural ? 'advance' : offsetMs > 0 ? 'resume' : 'take');
    pruneForkClips();
    scheduleForkSync();
}

/**
 * The on-air item ended with nothing queued behind it: the next row is a
 * live row, was not ready, or the rundown ends. Take it explicitly, as the
 * stock path does when no preload was armed.
 */
function onForkEnded(event: EngineEvent) {
    const tag = event.tag;
    // Between two fillers no row ends.
    if (!tag || isFallbackTag(tag)) return;
    const rowId = tagBase(tag);
    if (tag === lastClip?.tag) {
        lastClip.ended = event;
        if (waitsForEnd === playToken && !isTakeOnItsWay()) {
            if (liveLayer.last() || liveOnItsWay === liveOrders) waitsForWayBack = { token: playToken, before: tag, ended: event };
            // The engine may have gone on by itself, with a row that waited there. Without its answer: nothing.
            else followEngine(event).catch((error) => console.error('[CasparCG] advance after a clip that is not in the rundown failed', error));
            return;
        }
    }
    // The fallback can reach air first, also while a refill is in flight.
    const overNow = () => tag === forkForegroundTag
        || (isFallbackTag(forkForegroundTag) && !forkPendingTakeTag && rowId === currentKey);
    // The take of the same row is not on air yet, so this is the end of the one before it.
    if (!overNow() || tag === forkPendingTakeTag) return;
    if (isTakeOnItsWay()) {
        forkTakeInWork!.ended = event;
        if (forkTakeInWork!.isOver) giveUpRetake(event);
        return;
    }
    const token = playToken;
    // A refill in flight may still queue the next row; the engine then plays
    // it at once (an AUTO item on an ended layer) and reports it on air.
    // Taking it explicitly as well would restart it.
    void forkSyncIdle.then(() => {
        // The operator may have taken something meanwhile, also this same row.
        if (token !== playToken || !overNow() || rowId !== currentKey || forkWaitingTags.length > 0) return;
        advanceNext(true, rowId).catch((error) => console.error('[CasparCG] advance after ended failed', error));
    });
}

function onForkActionFailed(event: EngineEvent) {
    forkFault(`On-air action for ${event.tag} failed: ${event.reason}`);
    if (!/^CG\b/i.test(event.reason)) return;
    // A page is not where PlayOut thinks it is (an engine restart, a template
    // load error). Re-add it directly for the on-air row.
    const rowId = tagBase(event.tag);
    const redraw = async (row?: string) => {
        if (rowId !== currentKey) return;
        const item = findLiveItemById(rowId) ?? queuedItems.find((it) => queueKey(it) === rowId);
        if (item) await drawGraphics(item, row);
    };
    if (graphicsMode === 'combined') badgePage.loaded = false;
    const redrawn = graphicsMode === 'combined'
        ? redraw()
        // The event does not say which layer. The page that is still there is
        // not loaded again, and the texts of the row go on.
        : forgetMissingPages(event.reason).then(() => redraw(event.tag));
    redrawn.catch((error: any) => {
        console.warn('[CasparCG] Advisory recovery after a failed on-air action failed', error);
    });
}

/** Split mode: looks which of the two pages is gone. An engine that names the layer is believed. */
async function forgetMissingPages(reason: string): Promise<void> {
    const named = new RegExp(`\\b${PROGRAM_CHANNEL}-(\\d+)\\b`).exec(reason);
    await Promise.all([logoPage, badgePage].map(async (page) => {
        const gone = named ? Number(named[1]) === page.layer : await probeLayerOccupancy(page.layer) === 'empty';
        if (gone) forgetPage(page);
    }));
}

/**
 * `rowId` is on air. If it is not in the queue, as after a PLAY of another playlist that failed,
 * its own playlist is the one on air. False when no playlist has it.
 */
function queueRowsAround(rowId: string): boolean {
    if (queueContainsKey(queuedItems, rowId)) return true;
    const store = useRundownStore();
    const playlistId = pickRecoveryPlaylistId(store, relaunchCandidate?.onAir.playlistId, [rowId], '');
    if (!playlistId) return false;
    const queue = store.getPlayableItems(playlistId).map((i: any) => ({ ...i })) as PlayoutItem[];
    if (!queueContainsKey(queue, rowId)) return false;
    if (store.onAirPlaylistId !== playlistId) store.setPlaylistOnAir(playlistId, -1);
    queuedItems = queue;
    return true;
}

/** Nothing follows the live row that is up: it stays the row on air. */
async function keepLiveRow(item: PlayoutItem): Promise<void> {
    const key = queueKey(item);
    queueRowsAround(key);
    claimCurrentKey(key);
    isOffAir = false;
    isCasparPlaying.value = true;
    useRundownStore().setOnAirPlayingItemById(key);
    onAdvanceCallback?.(key);
    pushCheckpoint('');
    await casparPlayoutService.applyComplianceForItem?.(findLiveItemById(key) ?? item);
}

/**
 * The rundown does not end while something of ours is on air. Every end of it that is not a STOP of
 * the operator comes here: the last row ended, failed or was deleted. The engine already shows its
 * fallback or its fillers, and they stay. Without one: `stop`.
 */
async function endRundown(): Promise<void> {
    const token = playToken;
    let isFallbackLeft = shouldFinishOnFallback();
    if (isFallbackLeft) {
        // A take of a row that cannot play: asked again when that take is out of the way.
        if (isTakeOnItsWay()) {
            forkTakeInWork!.endsRundown = true;
            return;
        }
        // It does not end while something of ours is on air: a live row, or a clip, whose own end comes here again.
        const isLive = await isLiveUp();
        if (token !== playToken) return;
        const live = isLive ? liveLayer.last() : null;
        if (live?.by === 'row' && live.item) return keepLiveRow(live.item);
        if (!isFallbackTag(forkForegroundTag) && await adoptForkOnAir() && !lastClip?.ended) return;
        // After a clip the fallback is there, or needs a moment to open. If none played since the last STOP, it does not come by itself.
        if (!isLive && !lastClip && !fallbackHealth.rundownFinished) isFallbackLeft = await probeLayerOccupancy(CASPAR_LAYERS.video) !== 'empty';
        if (token !== playToken) return;
    }
    if (isFallbackLeft) {
        // The report of the fallback may not draw them: it came before, or a badge was drawn after it.
        drawFallbackGraphics();
        await finishRundownOnFallback();
    } else await casparPlayoutService.stop();
    onAdvanceCallback?.(null);
}

/** F1: does the end of the rundown leave the engine's fallback on air? */
function shouldFinishOnFallback(): boolean {
    const settings = getSettingsSnapshot() as any;
    return isForkMode()
        && isCasparConnected.value
        && settings.forkFillOnDry !== false
        && fallbackHealth.engineSet !== false
        && fallbackHealth.mode !== 'none';
}

/**
 * F1: the rundown ended naturally in fork mode. Release PlayOut's on-air
 * state exactly as Stop does, but leave layer 10 (the engine's fallback or
 * fillers) and the station ID alone.
 */
async function finishRundownOnFallback(): Promise<void> {
    playToken += 1;
    fenceForkNaturalCuts();
    invalidatePreloads();
    activeGuard.clear();
    playbackCoordinator.stop('rundown finished on the fallback');
    isCasparPlaying.value = false;
    currentCasparDurationMs.value = 0;
    claimCurrentKey(null);
    updateDisplayedTime(0);
    timelineTimers.forEach(clearTimeout);
    timelineTimers = [];
    pendingResumeSeekMs = 0;
    wasPlayingOnDisconnect = false;
    if (resumeEvalTimer) clearTimeout(resumeEvalTimer);
    resumeEvalTimer = null;
    const fallbackTag = isFallbackTag(forkForegroundTag) ? forkForegroundTag : null;
    resetForkState();
    isOffAir = true;
    // The fillers keep rotating: their next events belong to the same run.
    forkForegroundTag = fallbackTag;
    fallbackHealth.rundownFinished = true;
    await invoke('caspar_clear_playback').catch(() => {});
    await invoke('caspar_set_playback_paused', { paused: false }).catch(() => {});
    useRundownStore().stopPlaybackProgressTimer();
    pushCheckpoint('stop');
}

/**
 * D5: the layer's fallback clip and stall limit, from the settings. Sent on
 * every connect in fork mode and after a settings save. The engine keeps the
 * configuration per layer index (it survives `CLEAR`). A missing clip keeps
 * the stall check alone (a stall then skips to the AUTO background).
 */
export async function applyForkFallbackSettings(): Promise<void> {
    if (!isForkMode() || !isCasparConnected.value) return;
    await configureForkFallback();
}

async function configureForkFallback(): Promise<void> {
    const settings = getSettingsSnapshot() as any;
    // AE-2: an absolute local path goes to the engine as is, with forward slashes (FK-1).
    const clip = normalizeFallbackClip(String(settings.forkFallbackClip ?? 'playout/emergency'));
    const folder = normalizeFallbackClip(String(settings.forkFillerFolder ?? ''));
    const rawStall = Number(settings.forkStallTicks);
    const stall = Number.isFinite(rawStall) && rawStall >= 0 ? Math.round(rawStall) : 50;
    const channel = PROGRAM_CHANNEL;
    const layer = CASPAR_LAYERS.video;
    // AE-4 (C2): the engine rotates the filler folder by itself, so fillers
    // outlive PlayOut. The single clip stays the answer when the folder fails.
    if (folder && fallbackHealth.fillersUsable) {
        // F-e: the clip goes first. A fork engine keeps it behind the list as
        // the slate it airs when every filler fails; an older one drops it
        // when the list arrives, as before. A missing clip only costs the slate.
        if (clip) {
            try {
                await invoke<ForkReply>('caspar_fork_fallback', { channel, layer, clip, tag: FALLBACK_TAG, stall });
            } catch (error) {
                forkFault(`Fallback clip "${clip}" could not be set behind the fillers (${String((error as any)?.message || error)}); no slate if every filler fails.`);
            }
        }
        try {
            const reply = await invoke<ForkReply>('caspar_fork_fallback_list', {
                channel,
                layer,
                folder,
                shuffle: settings.forkFillerShuffle !== false,
                noRepeat: null,
                tag: FALLBACK_TAG,
                stall,
            });
            if (reply.code < 400) {
                fallbackHealth.mode = 'list';
                fallbackHealth.target = folder;
                resolveFrontendFaults('caspar-playout', (m) => /^(Fallback clip|Filler folder) "/.test(m));
                await readForkFallbackArmed();
                return;
            }
            forkFault(`Filler folder "${folder}" refused (${reply.body}); using the single fallback clip.`);
        } catch (error) {
            forkFault(`Filler folder "${folder}" could not be set (${String((error as any)?.message || error)}); using the single fallback clip.`);
        }
        fallbackHealth.fillersUsable = false;
    }
    try {
        await invoke<ForkReply>('caspar_fork_fallback', { channel, layer, clip: clip || null, tag: FALLBACK_TAG, stall });
        fallbackHealth.mode = clip ? 'clip' : 'none';
        fallbackHealth.target = clip;
        if (clip) resolveFrontendFaults('caspar-playout', (m) => m.startsWith('Fallback clip "'));
    } catch (error) {
        forkFault(`Fallback clip "${clip}" could not be set (${String((error as any)?.message || error)}); stall detection only. Deploy the templates or choose a clip in Settings.`);
        await invoke('caspar_fork_fallback', { channel, layer, clip: null, tag: null, stall }).catch(() => {});
        fallbackHealth.mode = 'none';
        fallbackHealth.target = '';
    }
    await readForkFallbackArmed();
}

/** AE-2: what the engine says about the layer's fallback (`QUEUE INFO` `fallback.set`). */
export async function readForkFallbackArmed(): Promise<boolean | null> {
    if (!isForkMode() || !isCasparConnected.value) {
        fallbackHealth.engineSet = null;
        return null;
    }
    try {
        const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video });
        fallbackHealth.engineSet = info ? info.fallback?.set === true : null;
    } catch {
        fallbackHealth.engineSet = null;
    }
    return fallbackHealth.engineSet;
}

async function detectEngineMode(): Promise<void> {
    let mode: EngineMode = 'stock';
    try {
        const report = await invoke<{
            mode: EngineMode;
            info: ForkQueueInfo | null;
            restarted: boolean;
            replayed: EngineEvent[];
            replayLost: boolean;
        }>('caspar_engine_detect');
        mode = report?.mode === 'fork' ? 'fork' : 'stock';
        // A known engine instance was replaced: every layer is empty now.
        if (report?.restarted) engineRestartSuspected = true;
        forkReplay = report?.replayed ?? [];
        if (report?.replayed?.length) {
            const aired = report.replayed.filter((e) => e.kind === 'onair').map((e) => tagBase(e.tag));
            invoke('push_diagnostic_log', {
                level: report.replayLost ? 'warn' : 'info',
                scope: 'caspar-recovery',
                message: `While PlayOut was away the engine aired ${aired.length} item(s)${aired.length ? `: ${aired.join(', ')}` : ''}${report.replayLost ? ' (some events fell out of the engine log)' : ''}. Recorded in the as-run.`,
            }).catch(() => {});
        }
    } catch (error) {
        // Rust stays in its undetected (stock) behaviour too.
        console.warn('[CasparCG] Engine mode detection failed; using the stock path', error);
    }
    if (mode !== engineMode.value) {
        console.info(`[CasparCG] Engine mode: ${mode}`);
        invoke('push_diagnostic_log', {
            level: 'info',
            scope: 'caspar-playout',
            message: `Engine mode: ${mode === 'fork' ? 'PlayOut fork (tagged queue, engine events)' : 'stock CasparCG'}`
        }).catch(() => {});
        const taking = forkTakeInWork;
        resetForkState();
        // It waits for this handshake.
        forkTakeInWork = taking;
    }
    engineMode.value = mode;
    if (mode === 'fork') await configureForkFallback();
}

/// Test hooks for fork mode (no Tauri event bus in vitest).
export const __forkTestHooks = {
    setEngineMode(mode: EngineMode) {
        engineMode.value = mode;
        resetForkState();
        forkReleasedAssets.clear();
    },
    handleEngineEvent,
    liveLeft: liveSound.left,
    runForkSync,
    adoptForkOnAir: () => adoptForkOnAir(),
    syncIdle: () => forkSyncIdle,
    engineInstanceChanged: (reason: string) => onEngineInstanceChanged(reason),
    state: () => ({
        foregroundTag: forkForegroundTag,
        pendingTakeTag: forkPendingTakeTag,
        waitingTags: [...forkWaitingTags],
        clipTags: [...forkClips.keys()],
        currentKey,
    }),
};

async function applyComplianceForPlayback(item: PlayoutItem, token: number): Promise<boolean> {
    if (token !== playToken) return false;
    await casparPlayoutService.applyComplianceForItem?.(item);
    return token === playToken;
}

/// Waiters for Rust's `caspar://foreground-confirmed` event (Phase 4).
let confirmWaiters: Array<{ uuid: string; resolve: (ok: boolean) => void }> = [];
/// Waiters for Rust's `caspar://foreground-position-confirmed` event: the new
/// clip has reported a `/file/time` sample inside its post-take reset window,
/// which CasparCG only publishes after the first frame is delivered.
let positionConfirmWaiters: Array<{ uuid: string; resolve: (ok: boolean) => void }> = [];

/// How long a take waits for first-frame proof before arming the next
/// `LOADBG … AUTO` anyway. By then the just-PLAYed clip has rendered for well
/// over a second, so the CasparCG first-tick AUTO race (see
/// `is_premature_auto_switch` in caspar.rs) cannot occur.
const PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS = 1500;

/// Row id of the clip Rust last proved is rendering on the program layer
/// (`caspar://foreground-position-confirmed`). Cleared by `claimCurrentKey`,
/// so a confirmation only ever vouches for the clip claimed as current.
let firstFrameConfirmedKey: string | null = null;

/// Every change of the on-air identity goes through here. The first-frame
/// proof belongs to one playback, and a new claim (even of the same row, on a
/// re-take) must earn it again before anything arms the background.
function claimCurrentKey(key: string | null) {
    currentKey = key;
    firstFrameConfirmedKey = null;
    onAirResumeOffset = null;
}

function noteFirstFrameConfirmed(uuid: string) {
    firstFrameConfirmedKey = uuid;
    positionConfirmWaiters = resolveWaiters(positionConfirmWaiters, uuid);
}

/// How a `preloadNextItemAt` caller relates to the first-frame proof.
/// `await-first-frame`: the caller knows nothing about the on-air clip (a
/// rundown edit, an adoption), so the preload waits for the proof and is
/// withheld if it never comes. `verified-by-caller`: the take/advance path
/// already waited on the proof and applied its own timeout policy.
type PreloadArmGate = 'await-first-frame' | 'verified-by-caller';

/// Wait until the on-air clip `key` has rendered its first frame. Resolves at
/// once when the proof for this claim has already arrived.
function waitForOnAirFirstFrame(key: string, timeoutMs: number): Promise<boolean> {
    if (firstFrameConfirmedKey === key) return Promise.resolve(true);
    return waitForPositionConfirmation(key, timeoutMs);
}

/// A live source plays on its own layer and never reports a layer-10 first
/// frame, so the gate cannot apply to it; the live path arms its successor the
/// way it always has.
function isOnAirLiveSource(): boolean {
    return queuedItems.some((it) => queueKey(it) === currentKey && it.type === 'live');
}

type ConfirmationWaiter = { uuid: string; resolve: (ok: boolean) => void };

function waitOnList(
    list: () => ConfirmationWaiter[],
    setList: (next: ConfirmationWaiter[]) => void,
    uuid: string,
    timeoutMs: number
): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
            if (!settled) {
                settled = true;
                resolve(ok);
            }
        };
        const entry: ConfirmationWaiter = { uuid, resolve: finish };
        setList([...list(), entry]);
        setTimeout(() => {
            setList(list().filter((w) => w !== entry));
            finish(false);
        }, timeoutMs);
    });
}

function resolveWaiters(list: ConfirmationWaiter[], uuid: string): ConfirmationWaiter[] {
    const remaining: ConfirmationWaiter[] = [];
    for (const waiter of list) {
        if (waiter.uuid === uuid) {
            waiter.resolve(true);
        } else {
            remaining.push(waiter);
        }
    }
    return remaining;
}

function waitForForegroundConfirmation(uuid: string, timeoutMs: number): Promise<boolean> {
    return waitOnList(() => confirmWaiters, (next) => { confirmWaiters = next; }, uuid, timeoutMs);
}

function waitForPositionConfirmation(uuid: string, timeoutMs: number): Promise<boolean> {
    return waitOnList(() => positionConfirmWaiters, (next) => { positionConfirmWaiters = next; }, uuid, timeoutMs);
}

/// Test hooks for the first-frame gate (no Tauri event bus in vitest).
export const __preloadGateTestHooks = {
    waitForPositionConfirmation,
    waitForForegroundConfirmation,
    resolvePositionConfirmation(uuid: string) {
        noteFirstFrameConfirmed(uuid);
    },
    resolveForegroundConfirmation(uuid: string) {
        confirmWaiters = resolveWaiters(confirmWaiters, uuid);
    },
    pendingPositionWaiters: () => positionConfirmWaiters.length,
    PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS,
};

const assertIngestorReady = (item: PlayoutItem) => {
    const status: IngestorStatus = (item as any).ingestorStatus || 'idle';

    if (status !== 'ready' && status !== 'idle') {
        throw new Error(
            `Cannot play item "${item.filename}" — Ingestor status is "${status}". Asset must be "ready" to play.\n` +
            `UUID: ${(item as any).playoutvueId || 'N/A'}\n` +
            (status === 'processing' ? 'Still processing on the Ingestor. Retry in a moment.' :
             status === 'error' ? 'The Ingestor reported an error for this asset. Check the Ingestor logs.' :
             status === 'missing' ? 'The asset was not found by the Ingestor.' :
             'Unexpected status.')
        );
    }
};

const getSettingsSnapshot = () => {
    try {
        return useSettingsStore();
    } catch {
        return {
            liveInputSourceName: '',
            localMediaPath: '',
            casparOscPort: 6250,
            cg: {
                stationIdEnabled: true,
            },
            cgExplanationTemplate: 'playout/advisory',
            cgCrawlTemplate: 'playout/crawl',
            cgCrawlText: '',
            cgCrawlActive: false,
            updateSettings: (() => {}) as (p: any) => void,
        } as ReturnType<typeof useSettingsStore>;
    }
};

const getConfiguredOscPort = () => {
    const port = Number(getSettingsSnapshot().casparOscPort || 6250);
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
        return 6250;
    }
    return Math.round(port);
};

const clearReconnectTimer = () => {
    if (!reconnectTimer) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
};

const startHeartbeat = () => {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
        if (!isCasparConnected.value || reconnectInFlight) return;
        // An answer also tells Rust that the graphics of the bar are still on air.
        sendRawCommand('INFO').then(() => invoke('graphics_seen')).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
};

const stopHeartbeat = () => {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
};

const markDisconnected = (reason: string, error?: unknown) => {
    if (error) {
        console.warn(`[CasparCG] ${reason}`, error);
    } else {
        console.warn(`[CasparCG] ${reason}`);
    }

    // Remember that a clip was on air when the transport dropped so the
    // reconnect handler can resume it after a genuine CasparCG restart.
    wasPlayingOnDisconnect = isCasparPlaying.value && currentKey != null;

    isCasparConnected.value = false;
    stopHeartbeat();
    if (wasPlayingOnDisconnect) scheduleOutageProbe(reason);
    if (reconnectRequested) {
        scheduleReconnect();
    }
};

/// A dropped AMCP socket alone is not an outage: the engine can keep playing
/// (and advancing on its LOADBG AUTO background) through a TCP blip. It is an
/// outage once the OSC clock has also been silent for the survival window, or
/// -- for a live source, which has no OSC clock -- once the supervisor says
/// the process is gone.
function engineLooksDead(): boolean {
    if (engineExitObserved) return true;
    if (isOnAirLiveSource()) return false;
    return Date.now() - lastOscTickAtMs >= RESUME_TICK_SURVIVAL_MS;
}

function scheduleOutageProbe(reason: string) {
    if (outageProbeTimer || engineLoss) return;
    outageProbeTimer = setTimeout(() => {
        outageProbeTimer = null;
        if (engineLoss || !isCasparPlaying.value || !currentKey || isCasparConnected.value) return;
        if (engineLooksDead()) {
            enterEngineOutage(reason);
        } else {
            // Inconclusive (the OSC clock is still ticking): look again.
            scheduleOutageProbe(reason);
        }
    }, RESUME_TICK_SURVIVAL_MS);
}

/// Freeze playout at the moment the engine was lost. Idempotent per outage.
function enterEngineOutage(reason: string) {
    if (engineLoss || !isCasparPlaying.value || !currentKey) return;
    // Nothing to bring back: the take goes out as soon as the connection stands.
    if (isTakeOnItsWay() && forkTakeInWork!.isConnecting) return;
    const key = currentKey;
    const liveItem = findLiveItemById(key);
    const positionMs = Math.max(0, Math.round(currentCasparMs.value));
    const durationMs = Math.max(0, Math.round(currentCasparDurationMs.value || (liveItem ? itemDurationMs(liveItem) : 0)));
    engineLoss = {
        key,
        positionMs,
        durationMs,
        lostAt: Date.now(),
        graphicsOnAir: graphicsWanted,
        crawlOnAir: !!getSettingsSnapshot().cgCrawlActive,
    };

    // Fence everything that belonged to the dead engine: in-flight dispatches
    // and preloads (token/generation), the JS end guard, and the Rust advance
    // (paused, so its OSC-silence deadline cannot fire an advance into a dead
    // server and skip through the rundown).
    playToken += 1;
    invalidatePreloads();
    activeGuard.clear();
    pendingResumeSeekMs = 0;
    if (resumeEvalTimer) clearTimeout(resumeEvalTimer);
    resumeEvalTimer = null;
    isCasparPlaying.value = false;
    liveLayer.releaseButton();
    invoke('caspar_set_playback_paused', { paused: true }).catch(() => {});

    // Stop the wall-clock progress (it would keep "playing" a clip no one
    // sees). stopPlaybackProgressTimer also clears the persisted snapshot, so
    // write it back: it is the fallback if PlayOut itself dies in the outage.
    try {
        useRundownStore().stopPlaybackProgressTimer();
    } catch { /* store unavailable */ }
    savePlaybackState(key, Date.now() - positionMs, durationMs, {
        itemId: key,
        path: liveItem?.path,
        trimInMs: (liveItem as any)?.trim_in_ms,
        trimOutMs: (liveItem as any)?.trim_out_ms,
        positionMs,
        updatedAt: Date.now(),
        channelOutputRateHz: getSettingsSnapshot().playoutProfile === 'PAL_1080P25' ? 25 : 50,
    });

    setEngineRecovery('outage', `CasparCG lost (${reason}) during "${liveItem?.filename || key}" at ${formatTimecode(positionMs)}. Waiting for the engine`, {
        itemId: key,
        filename: liveItem?.filename ?? null,
        positionMs,
    });
    recordFrontendFault('caspar-recovery', `CasparCG lost while on air: ${reason}`);
    pushCheckpoint('engine-lost');
}

const normalizeMediaPath = (rawPath: string) => {
    const settings = getSettingsSnapshot();
    let p = rawPath.replace(/\\/g, '/');
    const mediaRoot = (settings.localMediaPath || '').replace(/\\/g, '/').replace(/\/+$/, '');

    if (mediaRoot) {
        const pLower = p.toLowerCase();
        const rootLower = mediaRoot.toLowerCase();

        // Strip Windows verbatim prefix from both for comparison
        const pClean = p.replace(/^\/\/\?\//, '');
        const rootClean = mediaRoot.replace(/^\/\/\?\//, '');
        const pCleanLower = pClean.toLowerCase();
        const rootCleanLower = rootClean.toLowerCase();

        if (pCleanLower.startsWith(rootCleanLower)) {
            p = pClean.substring(rootClean.length).replace(/^\/+/, '');
        } else {
            // Try to find the media root base name in the path and strip from there
            const rootParts = rootClean.split('/');
            const rootBaseName = (rootParts[rootParts.length - 1] || '').toLowerCase();
            const pParts = pClean.split('/');
            const rootIdx = pParts.findIndex(s => s.toLowerCase() === rootBaseName);
            if (rootIdx >= 0) {
                p = pParts.slice(rootIdx + 1).join('/');
            } else if (!pClean.includes(':') && !pClean.startsWith('/')) {
                // Already a relative path — return as-is (preserves subdirectory structure)
                p = pClean;
            }
            // else: full absolute path that doesn't match media root.
            // Do NOT strip to just the filename — return the full path so
            // CasparCG can try to resolve it. This prevents the critical bug
            // where videos/...mp4 was stripped to just ...mp4.
        }
    }

    return p.replace(/"/g, '\\"');
};

const prepareCasparMediaPath = async (rawPath: string) => {
    if (!rawPath) return '';

    try {
        return await invoke<string>('prepare_caspar_media_path', {
            path: rawPath,
            mediaRoot: getSettingsSnapshot().localMediaPath || '',
            advertisedRoot: getAdvertisedMediaRoot() || null
        });
    } catch (error) {
        // AE-1: never guess a path for a registry asset outside the verified root.
        if (isMediaRootError(error)) throw error instanceof Error ? error : new Error(String(error));
        console.warn('[CasparCG] Falling back to direct path after prepare failure', rawPath, error);
        return normalizeMediaPath(rawPath);
    }
};

const disposeFeedbackListener = async () => {
    stopEndGuard();
    if (feedbackUnlisten) {
        try { feedbackUnlisten(); } catch (error) { console.warn('[CasparCG] Failed to detach OSC listener', error); }
        feedbackUnlisten = null;
    }
    if (tickUnlisten) {
        try { tickUnlisten(); } catch { /* ignore */ }
        tickUnlisten = null;
    }
    if (advanceUnlisten) {
        try { advanceUnlisten(); } catch { /* ignore */ }
        advanceUnlisten = null;
    }
    if (confirmUnlisten) {
        try { confirmUnlisten(); } catch { /* ignore */ }
        confirmUnlisten = null;
    }
    if (positionConfirmUnlisten) {
        try { positionConfirmUnlisten(); } catch { /* ignore */ }
        positionConfirmUnlisten = null;
    }
    if (prematureTransitionUnlisten) {
        try { prematureTransitionUnlisten(); } catch { /* ignore */ }
        prematureTransitionUnlisten = null;
    }
    if (liveLeftUnlisten) {
        try { liveLeftUnlisten(); } catch { /* ignore */ }
        liveLeftUnlisten = null;
    }
    if (engineEventUnlisten) {
        try { engineEventUnlisten(); } catch { /* ignore */ }
        engineEventUnlisten = null;
    }
    if (engineInstanceUnlisten) {
        try { engineInstanceUnlisten(); } catch { /* ignore */ }
        engineInstanceUnlisten = null;
    }
    confirmWaiters = [];
    positionConfirmWaiters = [];
    // Release the ensureFeedbackListener singleton promise so a subsequent
    // connect() re-runs the listener setup. Without this, disconnect()→connect()
    // short-circuits in ensureFeedbackListener (feedbackListenerPromise != null)
    // and never re-registers the OSC/advance listeners — the rundown freezes.
    feedbackListenerPromise = null;
};

const formatTimecode = (ms: number) => {
    const safeMs = Math.max(0, Math.round(ms));
    const h = String(Math.floor(safeMs / 3600000)).padStart(2, '0');
    const m = String(Math.floor((safeMs % 3600000) / 60000)).padStart(2, '0');
    const s = String(Math.floor((safeMs % 60000) / 1000)).padStart(2, '0');
    const f = String(Math.floor((safeMs % 1000) / FRAME_MS)).padStart(2, '0');
    return `${h}:${m}:${s}:${f}`;
};

const updateDisplayedTime = (ms: number) => {
    currentCasparMs.value = Math.max(0, Math.round(ms));
    currentCasparTime.value = formatTimecode(currentCasparMs.value);
};

const itemDurationMs = (item: PlayoutItem) => {
    if (item.type === 'live') return (item.plannedDuration || item.duration || 0) * 1000;
    const totalMs = item.duration_ms || (item as any).durationMs || (item.duration ? item.duration * 1000 : 0);
    const inMs = item.trim_in_ms ?? item.inPoint ?? 0;
    const outMs = item.trim_out_ms ? item.trim_out_ms : (item.outPoint > 0 ? item.outPoint : totalMs);
    if (outMs > inMs && inMs >= 0) return outMs - inMs;
    return totalMs;
};

/// Hydrate a PlayoutItem (store shape, may carry legacy `inPoint`/`outPoint`/
/// `shortPath`/`playoutvueId` fields) into a canonical RundownItem suitable
/// for the frame-accurate dispatch path. Centralizes the rawItem+hydrateItem
/// mapping that was previously duplicated inline in playItemAt,
/// advanceToNext, preloadNextItemAt, cue, and take — ensuring every AMCP
/// command is built from the same hydrated shape (plan §3 unification).
const hydratePlayoutItem = (item: PlayoutItem): RundownItem => {
    return hydrateItem({
        id: item.id,
        path: item.path || item.shortPath,
        playoutvue_id: item.playoutvueId || item.id,
        duration_ms: item.duration_ms || (item.duration ? item.duration * 1000 : 0) || 0,
        trim_in_ms: (item.trim_in_ms !== undefined && item.trim_in_ms > 0) ? item.trim_in_ms : (item.inPoint ?? 0),
        trim_out_ms: (item.trim_out_ms !== undefined && item.trim_out_ms > 0) ? item.trim_out_ms : (item.outPoint && item.outPoint > 0 ? item.outPoint : 0),
        fps_num: item.fps_num ?? 0,
        fps_den: item.fps_den ?? 0,
        fps: item.fps,
        mezzanine_ok: item.mezzanine_ok,
        // Audit F-7: carry the row's own name into the dispatch layer so its
        // errors can name the sub-clip rather than the parent's file.
        display_name: (item as any).display_name || item.filename,
        virtual_subclip: (item as any).virtualSubclip
    });
};

const stripMediaExtension = (value: string) => value.replace(/\.[^./\\]+$/, '');

const parseCasparTimecodeMs = (value: string, fps = PAL_FPS) => {
    const match = value.match(/(\d{2}):(\d{2}):(\d{2}):(\d{2})/);
    if (!match) return 0;
    const [, hours, minutes, seconds, frames] = match;
    const frameMs = 1000 / Math.max(1, fps);
    return (
        Number(hours) * 3600000 +
        Number(minutes) * 60000 +
        Number(seconds) * 1000 +
        Math.round(Number(frames) * frameMs)
    );
};

const parseSecondsToMs = (value: string) => {
    const seconds = Number.parseFloat(value);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.round(seconds * 1000);
};

const parseNumericXmlTag = (response: string, tagName: string) => {
    const match = response.match(new RegExp(`<${tagName}>([^<]+)</${tagName}>`, 'i'));
    if (!match?.[1]) return 0;
    const text = match[1].trim();
    if (text.includes('/')) {
        const parts = text.split('/');
        const num = Number.parseFloat(parts[0]?.trim() || '');
        const den = Number.parseFloat(parts[1]?.trim() || '');
        if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
            return num / den;
        }
    }
    const value = Number.parseFloat(text);
    return Number.isFinite(value) && value > 0 ? value : 0;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface ActiveProducerInfo {
    hasProducer: boolean;
    path: string;
    elapsedMs: number;
    durationMs: number;
    paused: boolean;
}

export const parseProducerInfoFromInfo = (response: string): ActiveProducerInfo => {
    const res = String(response || '');
    if (!res) {
        return { hasProducer: false, path: '', elapsedMs: 0, durationMs: 0, paused: false };
    }

    // Isolate foreground section if XML
    let fgSection = res;
    const fgMatch = res.match(/<foreground>([\s\S]*?)<\/foreground>/i);
    if (fgMatch?.[1]) {
        fgSection = fgMatch[1];
    }

    // Check if producer is explicitly empty or layer has no producer
    if (
        fgSection.includes('<producer>empty</producer>') ||
        fgSection.includes('<producer />') ||
        fgSection.includes('<producer/>') ||
        /producer\s*:\s*empty/i.test(fgSection)
    ) {
        return { hasProducer: false, path: '', elapsedMs: 0, durationMs: 0, paused: false };
    }

    // Extract clip path / filename in order of priority
    let clipPath = '';
    const pathTags = ['path', 'clip', 'name', 'file', 'filename'];
    for (const tag of pathTags) {
        const tagMatch = fgSection.match(new RegExp(`<${tag}>([^<]+)</${tag}>`, 'i'));
        if (tagMatch?.[1]?.trim()) {
            const candidate = tagMatch[1].trim();
            if (candidate && candidate.toLowerCase() !== 'empty') {
                clipPath = candidate;
                break;
            }
        }
    }

    if (!clipPath) {
        const textMatch = fgSection.match(/^\s*(?:path|file|clip)\s*:\s*(.+?)\s*$/im);
        if (textMatch?.[1]?.trim()) {
            clipPath = textMatch[1].trim();
        }
    }

    clipPath = clipPath.replace(/\\/g, '/').replace(/"/g, '');
    if (!clipPath || clipPath.toLowerCase() === 'empty') {
        return { hasProducer: false, path: '', elapsedMs: 0, durationMs: 0, paused: false };
    }

    // Paused state
    const pausedMatch = fgSection.match(/<paused>([^<]+)<\/paused>/i);
    const paused = pausedMatch?.[1] ? pausedMatch[1].trim().toLowerCase() === 'true' : /paused\s*:\s*true/i.test(fgSection);

    // Elapsed / position
    let elapsedMs = 0;
    const timeMatch = fgSection.match(/<time>([^<]+)<\/time>/i);
    if (timeMatch?.[1]) {
        const sec = Number.parseFloat(timeMatch[1].trim());
        if (Number.isFinite(sec) && sec >= 0) {
            elapsedMs = Math.round(sec * 1000);
        }
    }

    // Duration
    let durationMs = 0;
    const durMatch = fgSection.match(/<duration>([^<]+)<\/duration>/i);
    if (durMatch?.[1]) {
        const sec = Number.parseFloat(durMatch[1].trim());
        if (Number.isFinite(sec) && sec > 0) {
            durationMs = Math.round(sec * 1000);
        }
    }

    // Frame-based fallbacks
    const fpsVal = parseNumericXmlTag(fgSection, 'fps') ||
                   parseNumericXmlTag(fgSection, 'frame-rate') ||
                   parseNumericXmlTag(fgSection, 'framerate') ||
                   parseNumericXmlTag(res, 'frame_rate') ||
                   PAL_FPS;

    if (elapsedMs === 0) {
        const playedFrames = parseNumericXmlTag(fgSection, 'frames-played') ||
                             parseNumericXmlTag(fgSection, 'frame-number') ||
                             parseNumericXmlTag(res, 'frame_number');
        if (playedFrames > 0 && fpsVal > 0) {
            elapsedMs = Math.round((playedFrames / fpsVal) * 1000);
        }
    }

    if (durationMs === 0) {
        const totalFrames = parseNumericXmlTag(fgSection, 'nb-frames') ||
                            parseNumericXmlTag(fgSection, 'file-nb-frames') ||
                            parseNumericXmlTag(res, 'nb_frames');
        if (totalFrames > 0 && fpsVal > 0) {
            durationMs = Math.round((totalFrames / fpsVal) * 1000);
        }
    }

    if (durationMs === 0) {
        durationMs = parseDurationFromCasparResponse(fgSection) || parseDurationFromCasparResponse(res);
    }

    return {
        hasProducer: true,
        path: clipPath,
        elapsedMs,
        durationMs,
        paused,
    };
};

/// Extract the foreground producer path from an `INFO <ch>-<layer>` response
const parseForegroundPathFromInfo = (response: string) => {
    const info = parseProducerInfoFromInfo(response);
    return info.hasProducer ? info.path : '';
};

// Audit T2-10: the former `confirmAndRepairForeground` / `repairForegroundPlay`
// helpers (poll `INFO 1-10` after a natural advance and re-issue PLAY) were
// removed. They had no callers, and AGENTS.md §2 forbids re-issuing PLAY while
// a clip is on air because it destroys the LOADBG AUTO background buffer.

const parseDurationFromCasparResponse = (response: string) => {
    if (!response) return 0;

    const elapsedTotalMatch = response.match(/(?:\||\b)(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(?:\b|\|)/);
    if (elapsedTotalMatch?.[2]) {
        const durationMs = parseSecondsToMs(elapsedTotalMatch[2]);
        if (durationMs > 0) return durationMs;
    }

    const durationFieldMatch = response.match(/duration[^\d]{0,12}(\d+(?:\.\d+)?)/i);
    if (durationFieldMatch?.[1]) {
        const durationMs = parseSecondsToMs(durationFieldMatch[1]);
        if (durationMs > 0) return durationMs;
    }

    const secondsTags = ['duration', 'length', 'file-duration', 'clip-duration'];
    for (const tagName of secondsTags) {
        const tagValue = parseNumericXmlTag(response, tagName);
        const durationMs = parseSecondsToMs(String(tagValue));
        if (durationMs > 0) return durationMs;
    }

    const frameCount =
        parseNumericXmlTag(response, 'file-nb-frames') ||
        parseNumericXmlTag(response, 'nb-frames') ||
        parseNumericXmlTag(response, 'frame-count');
    if (frameCount > 0) {
        const fps =
            parseNumericXmlTag(response, 'fps') ||
            parseNumericXmlTag(response, 'frame-rate') ||
            parseNumericXmlTag(response, 'framerate') ||
            PAL_FPS;
        const durationMs = Math.round((frameCount / Math.max(1, fps)) * 1000);
        if (durationMs > 0) return durationMs;
    }

    const timecodeMatches = [...response.matchAll(/(\d{2}:\d{2}:\d{2}:\d{2})/g)];
    if (timecodeMatches.length > 0) {
        const lastMatch = timecodeMatches[timecodeMatches.length - 1]?.[1];
        if (lastMatch) {
            const durationMs = parseCasparTimecodeMs(lastMatch);
            if (durationMs > 0) return durationMs;
        }
    }

    return 0;
};

const parseDurationFromCasparList = (response: string, clipKey: string) => {
    const normalizedKey = stripMediaExtension((clipKey || '').replace(/\\/g, '/')).toLowerCase();
    const fallbackName = normalizedKey.split('/').pop() || normalizedKey;

    for (const line of response.split(/\r?\n/)) {
        const match = line.match(/^"([^"]+)"\s+\S+\s+(\d{2}:\d{2}:\d{2}:\d{2})/i);
        if (!match) continue;
        const [, rawEntryName, rawTimecode] = match;
        if (!rawEntryName || !rawTimecode) continue;
        const entryName = stripMediaExtension(rawEntryName).toLowerCase();
        if (entryName === normalizedKey || entryName.endsWith(`/${fallbackName}`) || entryName === fallbackName) {
            return parseCasparTimecodeMs(rawTimecode);
        }
    }

    return 0;
};

const queryActiveLayerDurationMs = async () => {
    try {
        const response = await sendRawCommand(`INFO ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.video}`);
        return parseDurationFromCasparResponse(response);
    } catch (error) {
        console.warn('[CasparCG] INFO duration lookup failed', error);
        return 0;
    }
};

const queryCasparDurationMs = async (item: PlayoutItem) => {
    const rawPath = (item.path || item.shortPath || '').trim();
    if (!rawPath || /^https?:/i.test(rawPath)) return 0;

    try {
        const preparedPath = await prepareCasparMediaPath(rawPath);
        const clipKey = stripMediaExtension(preparedPath.replace(/\\/g, '/').replace(/^\/+/, ''));
        if (!clipKey) return 0;

        const directory = clipKey.includes('/') ? clipKey.slice(0, clipKey.lastIndexOf('/')) : '';
        const listResponse = await sendRawCommand(directory ? `CLS "${directory}"` : 'CLS');
        const listDurationMs = parseDurationFromCasparList(listResponse, clipKey);
        if (listDurationMs > 0) {
            return listDurationMs;
        }

        return 0;
    } catch (error) {
        console.warn('[CasparCG] Failed to query clip metadata via AMCP', rawPath, error);
        return 0;
    }
};

const updateItemDurationFromMs = (item: PlayoutItem, durationMs: number) => {
    if (durationMs <= 0) return 0;
    const seconds = durationMs / 1000;
    item.duration = seconds;
    if (!item.plannedDuration) {
        item.plannedDuration = seconds;
    }
    return itemDurationMs(item);
};

const ensureItemDurationMs = async (item: PlayoutItem) => {
    const knownDurationMs = itemDurationMs(item);
    if (knownDurationMs > 0 || item.type === 'live') {
        return knownDurationMs;
    }

    const scanPath = (item.path || '').trim();
    if (!scanPath || /^https?:/i.test(scanPath)) {
        return 0;
    }

    const casparDurationMs = await queryCasparDurationMs(item);
    if (casparDurationMs > 0) {
        return updateItemDurationFromMs(item, casparDurationMs);
    }

    try {
        const metadata = await invoke<{ duration: string }>('scan_media', { filepath: scanPath });
        const scannedSeconds = Number.parseFloat(metadata.duration || '0');
        if (Number.isFinite(scannedSeconds) && scannedSeconds > 0) {
            item.duration = scannedSeconds;
            if (!item.plannedDuration) {
                item.plannedDuration = scannedSeconds;
            }
            return itemDurationMs(item);
        }
    } catch (error) {
        console.warn('[CasparCG] Failed to resolve item duration', scanPath, error);
    }

    return 0;
};

const waitForDurationResolution = async (item: PlayoutItem, timeoutMs: number): Promise<number> => {
    const start = Date.now();
    const interval = 250;
    while (Date.now() - start < timeoutMs) {
        const dur = await ensureItemDurationMs(item);
        if (dur > 0) {
            return dur;
        }
        await new Promise(resolve => setTimeout(resolve, interval));
    }
    return 0;
};

/// Late-resolve an active producer's duration and re-register it with the Rust
/// state machine so the watchdog deadline tracks the correct end point (plan
/// §2.1). Replaces the old JS `advanceTimer`-setting retry loop.
///
/// IMPORTANT: This function is only needed when the initial duration was
/// UNKNOWN (0) at dispatch time — e.g. an unresolved ingestor asset. When the
/// trim duration was already computed by `compute_frame_trim` +
/// `computeDurationMsFromTrim` (the normal path for all clips including
/// subclips), the initial `caspar_register_playback` call already armed the
/// watchdog with the correct `expected_out_point_ms`. Re-registering would
/// RESET the Rust state machine (position_ms=0, advance_fired=false,
/// position_ever_advanced=false) mid-playback, which is destructive:
///   - For short subclips (4s), the reset wipes accumulated OSC state and
///     can overwrite the correct trim-based `expectedOutPointMs` with the
///     OSC-reported FILE duration (e.g. 15.64s), causing the position-based
///     advance to never fire and the clip to freeze at EOF for 3s.
///   - The progress bar re-anchor causes a visible jump back to 0%.
/// `initialDurationMs` gates the refresh: if it's > 0, the function returns
/// immediately without touching the state machine or the progress timer.
async function refreshCurrentProducerDuration(
    item: PlayoutItem,
    key: string,
    token: number,
    initialDurationMs: number = 0
) {
    // If the dispatch path already computed a valid trim duration, the
    // watchdog is correctly armed. Do NOT re-register — that would reset
    // the Rust state machine mid-playback and overwrite the trim-based
    // expected_out_point_ms with the OSC file duration, breaking subclips.
    if (initialDurationMs > 0) {
        return;
    }

    for (let attempt = 0; attempt < 6; attempt += 1) {
        if (!isCasparPlaying.value || token !== playToken) return;

        let durationMs = currentCasparDurationMs.value;
        if (durationMs <= 0) {
            durationMs = await queryActiveLayerDurationMs();
        }

        if (durationMs > 0) {
            currentCasparDurationMs.value = durationMs;
            // Use itemDurationMs (respects trim_in_ms/trim_out_ms) rather
            // than updateItemDurationFromMs, which would mutate item.duration
            // with the OSC file duration and potentially return the wrong
            // value for trimmed subclips.
            const totalDurationMs = itemDurationMs(item);

            if (item.id && totalDurationMs > 0) {
                const store = useRundownStore();
                // Only re-anchor the progress timer if the resolved duration
                // is significantly different from what's already running.
                // This prevents the progress bar from snapping back to 0%.
                // The progress timer was already started by the advance path
                // with the correct trim duration; only override if we
                // genuinely resolved a different value.
            }

            const expectedOutPointMs = totalDurationMs; // Relative to trim start

            // Prepare paths for registration
            const currentRawPath = item.path || item.shortPath;
            const currentPath = (await prepareCasparMediaPath(currentRawPath)).replace(/\\/g, '/').replace(/"/g, '');

            const index = queuedItems.findIndex(it => queueKey(it) === key);
            const nextItem = index !== -1 ? queuedItems[index + 1] : null;
            let nextPath: string | null = null;
            if (nextItem && nextItem.type === 'video') {
                const nextRawPath = nextItem.path || nextItem.shortPath;
                nextPath = (await prepareCasparMediaPath(nextRawPath)).replace(/\\/g, '/').replace(/"/g, '');
            }

            // Re-register so the Rust watchdog deadline uses the resolved length.
            if (totalDurationMs > 0 && token === playToken && currentKey === key) {
                await invoke('caspar_register_playback', {
                    uuid: key,
                    durationMs: totalDurationMs,
                    expectedOutPointMs: expectedOutPointMs,
                    currentPath: currentPath,
                    nextPath: nextPath,
                    trimInMs: 0,
                    playGeneration: token
                }).catch((e: any) => {
                    console.warn('[CasparCG] Failed to re-register playback duration', e);
                });
            }
            return;
        }
        await wait(400);
    }
}

const buildLiveCommand = (preferredSource?: string) => {
    if (preferredSource && preferredSource.trim()) {
        return `PLAY ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.live} ${preferredSource.trim()}`;
    }
    const s = getSettingsSnapshot();
    if (s.decklinkInputDevice && s.decklinkInputDevice > 0) {
        const fmt = s.decklinkInputFormat && s.decklinkInputFormat !== 'auto' ? ` FORMAT ${s.decklinkInputFormat}` : '';
        return `PLAY ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.live} DECKLINK ${s.decklinkInputDevice}${fmt}`;
    }
    const source = (s.liveInputSourceName || '').trim();
    if (!source) return '';
    return `PLAY ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.live} ${source}`;
};

const sendRawCommandCore = async (cmd: string) => {
    return invoke<string>('caspar_send_command', { cmd });
};

/// Subscribe to the Rust-authoritative playback events (plan §2.1/§2.4).
/// `caspar://playback-tick` drives the single clock; `caspar://advance` drives
/// the single advance decision. The legacy per-OSC `caspar-osc` JS advance logic
/// and dual JS timers are removed.
const ensureFeedbackListener = async () => {
    if (feedbackListenerPromise) return feedbackListenerPromise;

    feedbackListenerPromise = (async () => {
        // Start the Rust OSC listener (configures UDP port + watchdog).
        await invoke<number>('configure_caspar_osc_listener', { port: getConfiguredOscPort() });

        await initEndGuard((itemId) => {
            console.warn('[EndGuard Callback] Playout stalled overtime! Forcing advance next.', itemId);
            invoke('push_diagnostic_log', {
                level: 'warn',
                scope: 'caspar-playout',
                message: `JS end guard triggered: item ${itemId} stalled`
            }).catch(() => {});
            // Pass natural=true so advanceToNext prefers the gapless LOADBG
            // AUTO path when the next item was preloaded. This avoids a hard
            // `PLAY` cut (and the black frame it introduces) on EOF stalls.
            // If no preload exists, advanceToNext falls back to playItemAt
            // (explicit PLAY) automatically. The itemId enables UUID-keyed
            // advance dedup.
            advanceNext(true, itemId).catch((e) => console.error(e));
        });

        if (!tickUnlisten) {
            tickUnlisten = await listen<PlaybackTickPayload>('caspar://playback-tick', (event) => {
                const { durationMs, currentUuid } = event.payload;
                lastOscTickAtMs = Date.now();
                // After a crash-resume the producer was SEEKed; report the
                // position into the item's window, not into the resumed tail.
                const offsetMs = resumeOffsetFor(currentUuid);
                const positionMs = event.payload.positionMs + offsetMs;
                updateDisplayedTime(positionMs);
                if (durationMs > 0 && currentCasparDurationMs.value <= 0) {
                    currentCasparDurationMs.value = durationMs + offsetMs;
                }
                // PlayOut-crash resume is checkpointed by Rust from its own
                // playback clock (recovery.rs); the per-second localStorage
                // snapshot this used to write is no longer needed.
            });
        }

        if (!advanceUnlisten) {
            advanceUnlisten = await listen<QualifiedAdvanceEvent>('caspar://advance', (event) => {
                const payload = event.payload;
                // Strict stale-advance guard: the backend's currently
                // registered UUID is the only authority. Do not fall back to
                // a rundown item id: a late UDP event can carry an old intent
                // record but must never advance the new on-air UUID.
                const uuid = payload?.currentUuid;
                if (!currentKey || uuid !== currentKey) return;
                // Audit T2-10: second fence. Every registration stamps the
                // frontend play generation (`playToken`) into Rust; an
                // advance emitted for an *earlier* registration of the same
                // UUID (a re-take of the same row while the old event was in
                // flight) carries the old generation and is dropped. A
                // generation of 0 means "not stamped" and is accepted.
                const generation = payload?.playGeneration;
                if (typeof generation === 'number' && generation > 0 && generation !== playToken) {
                    invoke('push_diagnostic_log', {
                        level: 'warn',
                        scope: 'caspar-playout',
                        message: `ADVANCE_REJECTED: stale generation ${generation} (current ${playToken}) for ${uuid}, reason=${payload?.reason}`
                    }).catch(() => {});
                    return;
                }
                advanceNext(true, uuid).catch((error) => {
                    console.error('[CasparCG] advanceNext error', error);
                });
            });
        }

        if (!confirmUnlisten) {
            confirmUnlisten = await listen<{ currentUuid: string | null }>('caspar://foreground-confirmed', (event) => {
                const uuid = event.payload?.currentUuid;
                if (!uuid || confirmWaiters.length === 0) return;
                confirmWaiters = resolveWaiters(confirmWaiters, uuid);
            });
        }

        if (!positionConfirmUnlisten) {
            positionConfirmUnlisten = await listen<{ currentUuid: string | null }>('caspar://foreground-position-confirmed', (event) => {
                const uuid = event.payload?.currentUuid;
                if (!uuid) return;
                noteFirstFrameConfirmed(uuid);
            });
        }

        if (!engineEventUnlisten) {
            engineEventUnlisten = await listen<EngineEvent>('caspar://engine-event', (event) => {
                handleEngineEvent(event.payload);
            });
        }

        if (!liveLeftUnlisten) {
            liveLeftUnlisten = await listen<string>('caspar://live-left', (event) => liveSound.left(event.payload));
        }

        if (!engineInstanceUnlisten) {
            engineInstanceUnlisten = await listen<{ instance: number | null; reason: string }>('caspar://engine-instance', (event) => {
                onEngineInstanceChanged(event.payload?.reason || 'new instance');
            });
        }

        if (!prematureTransitionUnlisten) {
            prematureTransitionUnlisten = await listen<{ currentUuid: string | null; observedPath?: string; earlyByMs?: number; message?: string }>(
                'caspar://premature-transition',
                (event) => {
                    const message = event.payload?.message
                        || `CasparCG switched to the preloaded clip ${event.payload?.observedPath ?? ''} early; the rundown ON AIR marker is out of sync until the next transition.`;
                    console.error('[CasparCG]', message);
                    recordFrontendFault('caspar-playout', message);
                }
            );
        }

        if (!templateDeployedUnlisten) {
            let debounceTimer: any = null;
            templateDeployedUnlisten = await listen<any>('caspar://template-deployed', (event) => {
                console.info('[CasparCG] Template deployment detected, synchronizing preset payload...', event?.payload);
                advisorySvgCache.invalidate();

                // 1. Synchronize Pinia settings store immediately
                if (event?.payload && typeof event.payload === 'object') {
                    try {
                        const settingsStore = useSettingsStore();
                        settingsStore.updateCgAdvisoryFromDeployedPreset(event.payload);
                    } catch (err) {
                        console.warn('[CasparCG] Failed to update settings store from deployed preset:', err);
                    }
                }

                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(async () => {
                    debounceTimer = null;
                    if (!isCasparConnected.value) return;

                    reconcileBarGraphics();

                    // 2. Refresh the graphics on air:
                    // If the page is already running, prefer in-place update (via CG UPDATE)
                    // so CasparCG updates shapes/fonts dynamically without destroying the CEF instance or blinking!
                    if (arePagesLoaded()) {
                        console.info('[CasparCG] Live in-place update of the on-air graphics with new preset styling...');
                        await casparPlayoutService.applyComplianceForItem?.(itemForGraphics());
                        // Nothing plays: the new files may bring the logo its own layer now.
                        if (!isCasparPlaying.value) convertToSplit();
                    } else {
                        // First run / unloaded: clear, wait 100ms, and add
                        forgetPage(badgePage);
                        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: badgePage.layer }).catch(() => {});
                        await new Promise(r => setTimeout(r, 100));
                        await casparPlayoutService.applyComplianceForItem?.(itemForGraphics());
                    }
                    forkGraphicsChanged();
                }, 120);
            });
        }

        if (!stationLogoUnlisten) {
            stationLogoUnlisten = await listen<StationLogo>(STATION_LOGO_EVENT, (event) => {
                useSettingsStore().setStationLogo(event.payload);
                drawChosenLogo().catch((error) => console.warn('[CasparCG] The new station logo was not drawn', error));
            });
        }
    })().catch((error) => {
        console.warn('[CasparCG] Failed to attach playback listeners', error);
        feedbackListenerPromise = null;
        throw error;
    });

    return feedbackListenerPromise;
};

/**
 * Query CasparCG Layer 10 to inspect running media on connect/reconnect.
 * If a clip is actively playing on air, adopt it seamlessly (sync UI, register
 * timing gate in Rust with elapsed position, arm next item via LOADBG ... AUTO,
 * re-apply Greek compliance) WITHOUT issuing any disruptive transport commands
 * (PLAY, LOAD, CLEAR).
 * If Layer 10 is idle or empty, fallback to persisted crash-resume evaluation.
 */
/// Channel ticks per second as SEEK/LENGTH and `QUEUE INFO` count them
/// (fields on an interlaced channel).
const channelTicksPerSecond = () => (getSettingsSnapshot().playoutProfile === 'PAL_1080P25' ? 25 : 50);

/**
 * Fork mode, on (re)connect or PlayOut relaunch: the engine kept playing its
 * queue, and `QUEUE INFO` names the row on air (`foreground.tag`). Adopt it
 * by id: no file-name matching, no INFO parsing. Returns false when nothing
 * of ours is on air (empty layer, the fallback, a foreign tag): the stock
 * adoption, the engine recovery or the relaunch plan then decide.
 */
async function adoptForkOnAir(): Promise<boolean> {
    let info: ForkQueueInfo | null = null;
    const askedAt = playToken;
    try {
        info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', {
            channel: PROGRAM_CHANNEL,
            layer: CASPAR_LAYERS.video,
        });
    } catch (error) {
        console.warn('[CasparCG] QUEUE INFO failed during adoption', error);
        return false;
    }
    const foreground = info?.foreground;
    const tag = foreground?.tag || '';
    // An engine that restarted meanwhile also changes the token, and still has to be recovered.
    const isOvertaken = () => {
        if (!isTakeOnItsWay() && !stopsUnderWay.size && (askedAt === playToken || engineLoss)) return false;
        // The operator took a row or pressed STOP meanwhile. A take needs the names that are in use.
        if (!forkPendingTakeTag) {
            forkForegroundTag ??= tag || null;
            forkOldTags = (info?.waiting ?? []).map((item) => item.tag);
        }
        return true;
    };
    if (isOvertaken()) return true;
    if (foreground && isFallbackTag(tag)) {
        // AE-4: the engine is on its fallback / fillers (it kept them up while
        // PlayOut was away). Not a foreign clip: the relaunch plan offers
        // Join schedule / Stay on fillers.
        forkForegroundTag = tag;
        fallbackHealth.onAir = {
            since: Date.now(),
            file: info?.fallback?.current ?? null,
            reason: 'adopted',
            count: fallbackHealth.onAir?.count ?? 1,
        };
        return false;
    }
    if (!foreground || !tag) return false;

    const rowId = tagBase(tag);
    const store = useRundownStore();
    if (!queueRowsAround(rowId)) return false;
    const index = queuedItems.findIndex((it) => queueKey(it) === rowId);
    const item = findLiveItemById(rowId) ?? queuedItems[index]!;
    const hydrated = hydratePlayoutItem(item);
    const trimInMs = hydrated.trim_in_ms || 0;
    // `frame`/`frames` count from the clip's SEEK point: they are the
    // position into, and the length of, the trimmed window.
    const ticks = channelTicksPerSecond();
    const positionMs = Math.max(0, Math.round((foreground.frame * 1000) / ticks));
    const durationMs = foreground.frames > 0
        ? Math.round((foreground.frames * 1000) / ticks)
        : Math.max(0, (hydrated.trim_out_ms || 0) - trimInMs);
    console.info(`[CasparCG] Fork engine has row ${rowId} on air (tag ${tag}) at ${(positionMs / 1000).toFixed(1)} s; adopting it.`);

    let path = '';
    try {
        path = (await prepareCasparMediaPath(hydrated.path)).replace(/\\/g, '/').replace(/"/g, '');
    } catch { /* the clock works without it */ }
    if (isOvertaken()) return true;
    claimCurrentKey(rowId);
    if (lastClip?.tag !== tag) lastClip = { tag };
    // The waiting items carry tags this session did not queue: the refill
    // below replaces them (EXPECT keeps that safe against a cut).
    fenceForkNaturalCuts();
    forkForegroundTag = tag;
    forkPendingTakeTag = null;
    isOffAir = false;
    waitsForWayBack = null;
    forkClips.set(tag, {
        path,
        seek: null,
        length: null,
        durationMs,
        trimInMs,
        rowId,
        item,
        tag,
        fingerprint: forkFingerprint(item),
        addsTemplate: false,
    });

    isCasparPlaying.value = true;
    playStartIndex.value = index;
    playStartTime.value = Date.now() - positionMs;
    forkOnAirEndsAt = durationMs > 0 ? playStartTime.value + durationMs : 0;
    currentCasparDurationMs.value = durationMs;
    updateDisplayedTime(positionMs);
    store.setOnAirPlayingItemById(rowId);
    if (store.onAirPlaylistId) store.setOnAirPlayingIndex(index);
    store.startPlaybackProgressTimer(rowId, durationMs, playStartTime.value);
    onAdvanceCallback?.(rowId);

    clearPlaybackState();
    wasPlayingOnDisconnect = false;
    lastOscTickAtMs = Date.now();
    if (resumeEvalTimer) {
        clearTimeout(resumeEvalTimer);
        resumeEvalTimer = null;
    }
    if (engineLoss) {
        engineLoss = null;
        setEngineRecovery('restored', `CasparCG kept playing "${item.filename || rowId}" through the outage; adopted it by tag`, {
            itemId: rowId,
            filename: item.filename ?? null,
            positionMs,
        });
    }
    invoke('caspar_register_playback', {
        uuid: rowId,
        durationMs,
        expectedOutPointMs: durationMs,
        currentPath: path,
        nextPath: null,
        trimInMs,
        playGeneration: playToken,
        takeId: `adopt-${Date.now()}`,
        rundownItemId: rowId,
        playbackInstanceId: `adopt-${tag}`,
        isAdopted: true,
        elapsedMs: trimInMs + positionMs,
    }).catch((error: any) => console.warn('[CasparCG] Failed to register the adopted clock', error));
    if (relaunchCandidate) {
        invoke('recovery_note', {
            event: 'relaunch-pickup',
            uuid: rowId,
            filename: item.filename,
            positionMs: nonNegativeInt(positionMs),
            detail: `CasparCG was still playing it (${relaunchCandidate.source}; fork tag ${tag})`,
        }).catch(() => {});
        consumeRelaunchCandidate();
    }
    pushCheckpoint('adopt');
    try {
        await casparPlayoutService.applyComplianceForItem?.(item);
    } catch (error) {
        console.warn('[CasparCG] Failed to apply compliance for the adopted row', error);
    }
    scheduleForkSync();
    return true;
}

/**
 * `caspar://engine-instance`: the engine restarted under a connected AMCP
 * session (its event seq went back, or `QUEUE INFO`/`EVENTS` showed a new
 * instance). Its queue is gone. The outage path re-queues from the
 * schedule; a handshake in progress does that itself.
 */
function onEngineInstanceChanged(reason: string) {
    if (!isForkMode()) return;
    engineRestartSuspected = true;
    liveLayer.isCleared(liveLayer.nextTurn());
    const taking = forkTakeInWork;
    resetForkState();
    if (taking?.isConnecting) forkTakeInWork = taking;
    if (!isCasparPlaying.value || !currentKey) {
        if (reconnectInFlight || !isCasparConnected.value) return;
        // Its layers are empty, also those of an idle channel.
        forgetPage(badgePage);
        forgetPage(logoPage);
        if (graphicsWanted) void drawGraphics(idleStationIdItem());
        void restoreCrawl(true);
        return;
    }
    enterEngineOutage(`CasparCG restarted (${reason})`);
    if (reconnectInFlight || !isCasparConnected.value) return;
    // Its layers are empty: the resumed row loads its pages, on its first frame.
    forgetPage(badgePage);
    forgetPage(logoPage);
    void restoreCrawl(true);
    const loss = engineLoss;
    engineLoss = null;
    if (loss) void runEngineRecovery(loss);
}

const synchronizeOnAirState = async () => {
    if (isForkMode() && await adoptForkOnAir()) return;
    let info = '';
    try {
        info = layerAnswer(await sendRawCommand(`INFO ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.video}`), CASPAR_LAYERS.video);
    } catch (err) {
        console.warn('[CasparCG] Failed to query active layer 10 info during handshake:', err);
    }

    const producerInfo = parseProducerInfoFromInfo(info);

    if (producerInfo.hasProducer && producerInfo.path) {
        console.info(
            `[CasparCG] Active on-air clip detected on Layer ${CASPAR_LAYERS.video}: "${producerInfo.path}" ` +
            `at ${(producerInfo.elapsedMs / 1000).toFixed(1)}s / ${(producerInfo.durationMs / 1000).toFixed(1)}s (paused: ${producerInfo.paused})`
        );

        const candidate = relaunchCandidate;
        const checkpoint = candidate?.onAir ?? null;
        // Same process (only the UI reloaded): Rust's registration is the
        // exact identity of what is on air.
        const live = await fetchLivePlayback();
        if (queuedItems.length === 0) {
            const store = useRundownStore();
            const playlistId = pickRecoveryPlaylistId(
                store,
                checkpoint?.playlistId,
                [live?.currentUuid, checkpoint?.uuid],
                producerInfo.path
            );
            if (playlistId) {
                if (store.onAirPlaylistId !== playlistId) store.onAirPlaylistId = playlistId;
                // Playable items only: gap markers are not in the playout queue
                // and would shift every index mapped back to the rundown.
                queuedItems = store.getPlayableItems(playlistId).map((i: any) => ({ ...i }));
            }
        }

        const adoptionQueue = queuedItems.map((it) => {
            const liveItem = findLiveItemById(queueKey(it)) ?? it;
            const hydrated = hydratePlayoutItem(liveItem);
            return {
                id: queueKey(it),
                path: liveItem.path || liveItem.shortPath || liveItem.filename || '',
                trimInMs: hydrated.trim_in_ms || 0,
                trimOutMs: hydrated.trim_out_ms || 0,
            };
        });
        const hints: AdoptionHint[] = [];
        if (live?.isPlaying && live.currentUuid) hints.push({ key: live.currentUuid, path: live.currentPath });
        if (checkpoint) {
            hints.push({ key: checkpoint.uuid, path: checkpoint.path });
            if (checkpoint.nextUuid) hints.push({ key: checkpoint.nextUuid, path: checkpoint.nextPath });
        }
        const nearIndex = checkpoint ? adoptionQueue.findIndex((c) => c.id === checkpoint.uuid) : -1;
        const matchIndex = resolveAdoptionIndex(adoptionQueue, producerInfo.path, producerInfo.elapsedMs, hints, nearIndex);

        // Frozen on its last frame: the clip is over, and the channel is
        // effectively off air. With a checkpoint the relaunch plan decides
        // what comes next; without one, adopting it advances at once (as before).
        const matched = matchIndex >= 0 ? adoptionQueue[matchIndex]! : null;
        const fileEnd = matched ? (matched.trimOutMs > 0 ? matched.trimOutMs : producerInfo.durationMs) : 0;
        const producerEnded = !!matched && fileEnd > 0 && producerInfo.elapsedMs >= fileEnd - PRODUCER_ENDED_TOLERANCE_MS;
        if (matched && producerEnded && candidate && checkpoint && !engineLoss) {
            const engine: EngineAtRelaunch = matched.id === checkpoint.uuid
                ? 'ended-on-current'
                : matched.id === checkpoint.nextUuid ? 'ended-on-next' : 'foreign';
            offerRelaunchRecovery(candidate, engine);
            return;
        }

        if (matchIndex >= 0) {
            const matchedItem = queuedItems[matchIndex]!;
            const matchedKey = queueKey(matchedItem);
            console.info(`[CasparCG] Successfully adopted on-air clip: "${matchedItem.filename}" (key: ${matchedKey})`);

            const hydrated = hydratePlayoutItem(matchedItem);
            const totalDur = producerInfo.durationMs > 0 ? producerInfo.durationMs : hydrated.duration_ms;
            const trimIn = hydrated.trim_in_ms || 0;
            const trimOut = hydrated.trim_out_ms > 0 ? hydrated.trim_out_ms : (totalDur > 0 ? totalDur : 0);
            const effectiveDur = trimOut > trimIn ? trimOut - trimIn : totalDur;
            const normalizedElapsed = Math.max(0, producerInfo.elapsedMs - trimIn);

            claimCurrentKey(matchedKey);
            isCasparPlaying.value = true;
            playStartIndex.value = matchIndex;
            playStartTime.value = Date.now() - normalizedElapsed;
            currentCasparDurationMs.value = effectiveDur;
            updateDisplayedTime(normalizedElapsed);

            const store = useRundownStore();
            store.setOnAirPlayingItemById(matchedItem.id);
            if (store.onAirPlaylistId) {
                store.setOnAirPlayingIndex(matchIndex);
            }
            store.startPlaybackProgressTimer(matchedItem.id, effectiveDur, playStartTime.value);
            onAdvanceCallback?.(matchedKey);

            clearPlaybackState();
            wasPlayingOnDisconnect = false;
            lastOscTickAtMs = Date.now();
            if (resumeEvalTimer) {
                clearTimeout(resumeEvalTimer);
                resumeEvalTimer = null;
            }
            if (engineLoss) {
                // The engine outlived the outage (only the transport dropped):
                // the clip is still on air, so adopting it is the recovery.
                engineLoss = null;
                setEngineRecovery('restored', `CasparCG kept playing "${matchedItem.filename}" through the outage; adopted it`, {
                    itemId: matchedKey,
                    filename: matchedItem.filename ?? null,
                    positionMs: normalizedElapsed,
                });
            }

            let nextPath: string | null = null;
            if (matchIndex + 1 < queuedItems.length) {
                const nextItem = queuedItems[matchIndex + 1]!;
                if (nextItem.type === 'video') {
                    const nextHydrated = hydratePlayoutItem(nextItem);
                    if (nextHydrated.path) {
                        nextPath = await prepareCasparMediaPath(nextHydrated.path);
                    }
                }
            }

            try {
                await invoke('caspar_register_playback', {
                    uuid: matchedKey,
                    durationMs: totalDur,
                    expectedOutPointMs: effectiveDur,
                    currentPath: hydrated.path,
                    nextPath,
                    trimInMs: trimIn,
                    trimOutMs: trimOut,
                    playGeneration: playToken,
                    takeId: `adopt-${Date.now()}`,
                    rundownItemId: matchedItem.id,
                    playbackInstanceId: `adopt-${matchedKey}`,
                    trimRevision: (matchedItem as any).trim_revision || 0,
                    isAdopted: true,
                    elapsedMs: producerInfo.elapsedMs,
                });
            } catch (err) {
                console.warn('[CasparCG] Failed to register adopted playback in Rust:', err);
            }
            // CasparCG never stopped: the pickup was the whole recovery.
            if (relaunchCandidate) {
                invoke('recovery_note', {
                    event: 'relaunch-pickup',
                    uuid: matchedKey,
                    filename: matchedItem.filename,
                    positionMs: nonNegativeInt(normalizedElapsed),
                    detail: `CasparCG was still playing it (${relaunchCandidate.source})`,
                }).catch(() => {});
                consumeRelaunchCandidate();
            }
            pushCheckpoint('adopt');

            try {
                await casparPlayoutService.applyComplianceForItem?.(matchedItem);
            } catch (err) {
                console.warn('[CasparCG] Failed to apply compliance for adopted item:', err);
            }

            if (matchIndex + 1 < queuedItems.length) {
                const token = playToken;
                const epoch = preloadGeneration;
                preloadNextItemAt(matchIndex + 1, token, 6, 250, epoch).catch((err) => {
                    console.warn('[CasparCG] Preloading next item after adoption failed:', err);
                });
            }

            return;
        } else {
            console.warn(`[CasparCG] Active on-air clip "${producerInfo.path}" could not be matched in rundown.`);
        }
    }

    const engineAtRelaunch: EngineAtRelaunch = producerInfo.hasProducer && producerInfo.path ? 'foreign' : 'empty';

    if (engineLoss) {
        // Layer 10 is empty: the engine restarted and the interrupted clip is
        // gone. Detached from the handshake so a slow or failed resume can
        // never fail the connection itself (which would loop reconnects).
        const loss = engineLoss;
        engineLoss = null;
        void runEngineRecovery(loss);
        return;
    }

    if (relaunchCandidate && !relaunchOffer.value) {
        offerRelaunchRecovery(relaunchCandidate, engineAtRelaunch);
        return;
    }

    scheduleResumeEvaluation();
};

/// Occupancy of one program-channel layer, from `INFO <ch>-<layer>`.
export type LayerOccupancy = 'present' | 'empty' | 'unknown';

/// Tolerant of the INFO shapes CasparCG 2.x returns: `<producer>empty</producer>`,
/// a nested `<producer><type>empty-producer</type></producer>`, or a real
/// producer (`ffmpeg`, `html-producer`, …). `unknown` when no producer is named.
export const parseLayerOccupancy = (response: string): LayerOccupancy => {
    const res = String(response || '');
    const fg = res.match(/<foreground>([\s\S]*?)<\/foreground>/i);
    const section = fg?.[1] ?? res;
    if (/<producer\s*\/>/i.test(section)) return 'empty';
    const producer = section.match(/<producer>([\s\S]*?)<\/producer>/i);
    if (!producer) return 'unknown';
    const inner = (producer[1] ?? '').trim();
    if (!inner || /^empty$/i.test(inner) || /<type>\s*empty(?:-producer)?\s*<\/type>/i.test(inner)) return 'empty';
    return 'present';
};

async function probeLayer(layer: number): Promise<{ occupancy: LayerOccupancy; info: string }> {
    try {
        const info = layerAnswer(await sendRawCommand(`INFO ${PROGRAM_CHANNEL}-${layer}`), layer);
        return { occupancy: parseLayerOccupancy(info), info };
    } catch (error) {
        // An AMCP application error (404: no such layer) means nothing is
        // there; a transport error means we do not know.
        const message = String((error as any)?.message || error || '');
        // On the live layer only a sure answer counts: a source that is still opening is there.
        const isEmpty = layer === CASPAR_LAYERS.live ? /code 404/i : /code 4\d\d/i;
        return { occupancy: isEmpty.test(message) ? 'empty' : 'unknown', info: '' };
    }
}
/// Once more when the answer was cut off: taking it for "nothing there" would put a second logo on air.
async function probePage(layer: number) {
    const first = await probeLayer(layer);
    if (first.occupancy !== 'unknown') return first;
    await wait(100);
    return await probeLayer(layer);
}
const probeLayerOccupancy = async (layer: number) => (await probeLayer(layer)).occupancy;

const idleStationIdItem = () => ({
    id: IDLE_ITEM_ID,
    title: 'Station ID',
    path: '',
    duration: 0,
    complianceRating: 'none',
    complianceText: '__LOGO_ONLY__',
    complianceDescriptors: [],
}) as any;

/// What the graphics show now: the row on air, or nothing but the logo.
const itemForGraphics = (): PlayoutItem => {
    if (!lastAppliedComplianceItem || !isCasparPlaying.value) return idleStationIdItem();
    const waiting = liveRowWaiting();
    return waiting?.id === lastAppliedComplianceItem.id ? waiting : lastAppliedComplianceItem;
};

const pageOf = (draw: PageDraw) => (draw.page === 'logo' ? logoPage : badgePage);

const arePagesLoaded = () => badgePage.loaded && (graphicsMode === 'combined' || logoPage.loaded);
const isGraphicsMissing = () => graphicsWanted && !arePagesLoaded();

/// One page: updated in place while it runs, so that nothing blinks, and loaded
/// when it does not (first run, after a deploy, or when the update found nothing).
async function drawPage(draw: PageDraw, isWanted: () => boolean): Promise<void> {
    const page = pageOf(draw);
    const engine = enginesEnded;
    if (page.loaded) {
        try {
            await invoke('caspar_cg_update', { channel: PROGRAM_CHANNEL, layer: draw.layer, data: draw.data });
            return;
        } catch (e) {
            console.warn(`[CasparCG] Failed to update CG on layer ${draw.layer}, attempting re-add:`, e);
            page.loaded = false;
            if (engine !== enginesEnded) return;
        }
    }

    // Ensure previous instance is cleanly cleared so CasparCG offscreen CEF loads the updated HTML from disk
    await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: draw.layer }).catch(() => {});
    if (!isWanted()) return;
    const cleared = page.cleared;
    await invoke('caspar_cg_add', {
        channel: PROGRAM_CHANNEL,
        layer: draw.layer,
        template: draw.template,
        play: true,
        data: draw.data
    }).then(() => {
        if (page.cleared !== cleared) return;
        if (page === logoPage) logoPageIsNew();
        else page.loaded = true;
    }).catch((e: any) => {
        console.warn(`[CasparCG] Failed to add CG on layer ${draw.layer}`, e);
    });
}

/// Every draw or clear of the graphics that Aether orders itself. A conversion
/// that sees another one after its own stands down.
let graphicsOrders = 0;

/**
 * Draws the graphics of an item now, on the pages of the current mode. `row` is
 * the tag of the row on air when this only repeats what it shows already.
 */
async function drawGraphics(item: PlayoutItem, row?: string): Promise<void> {
    if (!isCasparConnected.value) return;
    const settings = getSettingsSnapshot();
    graphicsOrders += 1;

    timelineTimers.forEach(clearTimeout);
    timelineTimers = [];
    lastAppliedComplianceItem = item;
    // Nothing older waits for the row any more.
    if (liveRowAsk?.item.id === item.id) liveRowAsk.isDrawn = true;
    graphicsWanted = true;
    const token = playToken;
    // A take that started after this order has sent its `PLAY`: its lines draw the
    // graphics, and load what is not loaded. Nothing of ours may come behind them.
    const isOvertaken = () => token !== playToken && forkPendingTakeTag !== null;

    // Ensure legacy PNG layers (31 & 34) are cleared defensively
    await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.rating }).catch(() => {});
    await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.tp }).catch(() => {});

    // Custom SVGs (swappable without code changes) are read once per set
    // of paths, not on every item.
    await advisorySvgCache.get(settings as any);
    // In fork mode the engine cuts by itself, also while we wait here: the row on air by then
    // decides what is drawn, or the bare logo after a STOP. Otherwise the rating of the row
    // before it would stay on the new one.
    const wanted = () => (isForkMode() ? lastAppliedComplianceItem : item);
    let drawn: PlayoutItem | null = null;
    for (let target = wanted(); target && target !== drawn; target = wanted()) {
        await settleGraphicsMode();
        if (isOvertaken()) break;
        if (wanted() !== target) continue;
        drawn = target;
        const isWanted = () => wanted() === target && !isOvertaken();
        // Another logo can be chosen, and drawn, during any wait above: the old one may not follow it.
        const data = buildAdvisoryCgData(target, settings as any, advisorySvgCache.now(settings as any));
        const draws = pageDraws(graphicsMode, data, advisoryTemplateName(settings as any), target === item ? row : undefined);
        // Together, and each on its own: one that fails does not reload the other.
        await Promise.all(draws.map((draw) => drawPage(draw, isWanted)));
        if (graphicsMode === 'combined' && logoPage.loaded) {
            // One page draws everything again: never two logos.
            await clearLogoPage();
        }
        advisoryDrawnAt = Date.now();
    }
    pushCheckpoint('');
}

/// Takes the logo off layer 30. When that fails it still counts as loaded, and the
/// next row or draw of the mode with one page tries again.
async function clearLogoPage(): Promise<void> {
    await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: logoPage.layer })
        .then(() => forgetPage(logoPage))
        .catch((e) => console.warn(`[CasparCG] Failed to clear layer ${logoPage.layer}`, e));
}

let logoOrders = 0;
/**
 * The operator chose another station logo. Only the page that draws the logo hears of it, and
 * `logo_only` tells it to leave everything else as it is: with one page for everything, the badge
 * and its texts go on, also when the engine cut to another row meanwhile.
 */
async function drawChosenLogo(): Promise<void> {
    if (!isCasparConnected.value) return;
    const order = ++logoOrders;
    const settings = getSettingsSnapshot() as any;
    const svgs = await advisorySvgCache.get(settings);
    // A later choice draws itself.
    if (order !== logoOrders || !isCasparConnected.value) return;
    if (!arePagesLoaded()) {
        // Nothing on air, and the logo is turned off for then: it comes with the next take.
        if (graphicsWanted || settings.cg?.stationIdEnabled !== false) await drawAllAgain();
    } else {
        await updateLogo(settings, svgs);
    }
    if (!isCasparPlaying.value) convertToSplit();
    forkGraphicsChanged();
}

function drawAllAgain(): Promise<void> {
    const isRowOnAir = isForkMode() && isCasparPlaying.value;
    return drawGraphics(itemForGraphics(), isRowOnAir ? forkForegroundTag ?? undefined : undefined);
}

/** For pages that are loaded. */
async function updateLogo(settings: any, svgs: AdvisorySvgs): Promise<void> {
    // A conversion on its way has the logo of before.
    graphicsOrders += 1;
    const draw = pageDraws(graphicsMode, buildAdvisoryCgData(itemForGraphics(), settings, svgs), advisoryTemplateName(settings))[0]!;
    try {
        await invoke('caspar_cg_update', { channel: PROGRAM_CHANNEL, layer: draw.layer, data: { ...(draw.data as object), logo_only: true } });
        // The lines of a row that cut in just now had the logo of before.
        advisoryDrawnAt = Date.now();
    } catch (error) {
        console.warn(`[CasparCG] Layer ${draw.layer} did not take the new logo, loading its page again:`, error);
        forgetPage(pageOf(draw));
        await drawAllAgain();
    }
}

/** The STOP that ended without the logo of the station. Any other order since then ends its claim. */
let stopToFinish: { token: number; order: number } | null = null;
/**
 * The read of a file has ended, and something went out without it. A row on air gets the logo,
 * and only where that has a layer of its own: there it cannot touch a rating or its texts. The
 * rest is for the rows that come.
 */
async function drawLateArtwork(hasFailed: boolean): Promise<void> {
    if (!isCasparConnected.value) return;
    const settings = getSettingsSnapshot() as any;
    if (stopToFinish?.token === playToken && stopToFinish.order === graphicsOrders) {
        if (!advisorySvgCache.isLogoLate(settings)) await finishStopGraphics();
        return;
    }
    if (hasFailed) return;
    scheduleForkSync();
    // A row that is on its way gets it when it is on air (`redrawIfBehind`).
    if (forkPendingTakeTag !== null || graphicsMode !== 'split' || !logoPage.loaded) return;
    await updateLogo(settings, advisorySvgCache.now(settings));
}

/** The page of the logo has drawn before the page on 32, with the same logo, goes away. */
const CONVERSION_OVERLAP_MS = 700;
/// The last conversion. Resolves when it is done or has cleaned up after itself.
let splitConversion: Promise<void> = Promise.resolve();

/**
 * Nothing plays and one page draws the logo: gives the logo its own layer, if the
 * files of the engine allow it. The new page comes up under the old one, then the
 * old one goes and comes back without a logo. A take, a STOP or any other order
 * meanwhile wins: the old page stays, and layer 30 is cleared again.
 */
function convertToSplit(): void {
    const isDue = () => graphicsMode === 'combined' && badgePage.loaded && isCasparConnected.value && !isCasparPlaying.value;
    if (!isDue()) return;
    const token = playToken;
    const order = graphicsOrders;
    const cleared = badgePage.cleared;
    const isStale = () => !isDue() || token !== playToken || order !== graphicsOrders || cleared !== badgePage.cleared;
    let isDone = false;
    splitConversion = splitConversion.then(async () => {
        if (isStale()) return;
        const { mode, reason } = await askGraphicsMode();
        if (mode !== 'split' || isStale()) return;
        const settings = getSettingsSnapshot() as any;
        const svgs = await advisorySvgCache.get(settings);
        if (isStale()) return;
        const [logo] = pageDraws('split', buildAdvisoryCgData(idleStationIdItem(), settings, svgs), ADVISORY_TEMPLATE);
        try {
            await invoke('caspar_cg_add', { channel: PROGRAM_CHANNEL, layer: logo!.layer, template: logo!.template, play: true, data: logo!.data });
            // Two pages draw it now: a row that comes up meanwhile clears layer 30.
            logoPageIsNew();
            for (let waited = 0; waited < CONVERSION_OVERLAP_MS && !isStale(); waited += 50) await wait(50);
        } catch (error) {
            console.warn('[CasparCG] The page of the logo could not be loaded', error);
            await clearLogoPage();
            return;
        }
        if (isStale()) {
            await clearLogoPage();
            return;
        }
        // From here on whoever draws first, a take or the draw below, clears layer 32
        // and loads its page. That also makes up for this CLEAR if it fails.
        forgetPage(badgePage);
        setGraphicsMode('split', reason);
        isDone = true;
        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: badgePage.layer }).catch(() => {});
    }).catch((error) => console.warn('[CasparCG] Moving the logo to its own layer failed', error));
    // Not inside the conversion: a draw waits for it.
    void splitConversion.then(async () => {
        if (isDone && token === playToken && order === graphicsOrders) await drawGraphics(idleStationIdItem());
    });
}

/// Layers 31, 32 and 34, and whatever runs there.
async function clearBadge(): Promise<void> {
    graphicsOrders += 1;
    timelineTimers.forEach(clearTimeout);
    timelineTimers = [];
    forgetPage(badgePage);
    lastAppliedComplianceItem = null;
    for (const layer of [CASPAR_LAYERS.rating, CASPAR_LAYERS.explanation, CASPAR_LAYERS.tp]) {
        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer }).catch(() => {});
    }
}

/** The two `CLEAR` of a STOP. They go out once, whoever asks first. */
interface StopClears { sent: Promise<void> | null; send: () => Promise<void>; isOver: Promise<void> }
const stopsUnderWay = new Set<StopClears>();
/** Longer than a STOP waits for the logo, which is the only file that it waits for. */
const TAKE_WAITS_FOR_STOP_MS = 1_000;

function expectStopClears(): StopClears {
    let end = () => {};
    const mine: StopClears = {
        sent: null,
        isOver: new Promise((resolve) => { end = resolve; }),
        send: () => mine.sent ??= clearVideoAndLive().finally(() => {
            stopsUnderWay.delete(mine);
            end();
        }),
    };
    stopsUnderWay.add(mine);
    return mine;
}

/** Both at once: with one after the other, a take that no longer waits could come between them. */
async function clearVideoAndLive(): Promise<void> {
    if (!isCasparConnected.value) return;
    const commands = [CASPAR_LAYERS.video, CASPAR_LAYERS.live].map((layer) => `CLEAR ${PROGRAM_CHANNEL}-${layer}`);
    const turn = liveLayer.nextTurn();
    const replies = await Promise.allSettled(commands.map(sendRawCommandCore));
    if (replies[1]!.status === 'fulfilled') liveLayer.isCleared(turn);
    // Only what failed counts: the second can go through on a new connection, and the
    // reconnect that the first one asks for has to run all the same.
    await Promise.all(replies.map((reply, at) => reply.status === 'rejected'
        ? followReply(commands[at]!, Promise.reject(reply.reason))
        : null));
}

/**
 * Before a take loads anything: the `CLEAR` of a STOP that came before it would take
 * the new clip off again. A STOP that is held up does not hold the take for long:
 * the take sends them itself then.
 */
async function letStopClearFirst(): Promise<void> {
    if (!stopsUnderWay.size) return;
    const stops = [...stopsUnderWay];
    const waitForAll = async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            Promise.all(stops.map((stop) => stop.isOver)),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, TAKE_WAITS_FOR_STOP_MS); }),
        ]);
        clearTimeout(timer);
    };
    await waitForAll();
    const unsent = stops.filter((stop) => stopsUnderWay.has(stop) && !stop.sent);
    if (!unsent.length) return;
    // The STOP reports what fails.
    for (const stop of unsent) stop.send().catch(() => {});
    await waitForAll();
}

/// A template of the station's own is cleared at STOP, as ever: what it would do is not known.
const staysLogoAtStop = () => getSettingsSnapshot().cg?.stationIdEnabled !== false
    && (graphicsMode === 'split' || usesOwnTemplate());

/**
 * STOP, first: the badge, its texts and the tag go at once. `finishStopGraphics` may
 * never run: a take can overtake the STOP, or the connection can go away.
 */
async function takeBadgeOff(): Promise<void> {
    graphicsOrders += 1;
    lastAppliedComplianceItem = null;
    const engine = enginesEnded;
    const staysLogo = staysLogoAtStop();
    if (graphicsMode === 'split' || !badgePage.loaded || !staysLogo) {
        forgetPage(badgePage);
        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: badgePage.layer }).catch(() => {});
    }
    if (!staysLogo) return;
    const settings = getSettingsSnapshot() as any;
    // The video is still on air, and a take may be right behind: nothing is waited for, unless
    // this is the first to need the logo. Then it is as long as a disk that answers takes.
    let svgs = advisorySvgCache.now(settings);
    if (svgs.keepLogo && !svgs.customLogoSvg) ({ svgs } = await advisorySvgCache.getSoon(settings));
    if (engine !== enginesEnded) return;
    if (svgs.keepLogo && !svgs.customLogoSvg && graphicsMode === 'combined' && badgePage.loaded) {
        // An older page would draw its own logo instead. One with the badge on it goes.
        forgetPage(badgePage);
        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: badgePage.layer }).catch(() => {});
        return;
    }
    const data = buildAdvisoryCgData(idleStationIdItem(), settings, svgs);
    const loaded = pageDraws(graphicsMode, data, advisoryTemplateName(settings)).filter((draw) => pageOf(draw).loaded);
    // One that does not take the update is cleared, and loaded again by the next draw.
    await Promise.all(loaded.map((draw) => drawPage(draw, () => false)));
}

/**
 * STOP, last, when layer 10 is empty and no line of a row can run any more: a row
 * that reached air during the STOP may have drawn its badge and tag again. The logo
 * stays, without a tag, and the page of 32 is loaded again, empty, for the next take.
 */
async function finishStopGraphics(): Promise<void> {
    stopToFinish = null;
    if (staysLogoAtStop()) {
        const token = playToken;
        const { isLogoLate } = await advisorySvgCache.getSoon(getSettingsSnapshot() as any);
        if (token !== playToken) return;
        if (isLogoLate) {
            // The STOP ends here all the same. `drawLateArtwork` does the rest.
            const isOff = takeBadgeOff();
            stopToFinish = { token, order: graphicsOrders };
            await isOff;
            pushCheckpoint('');
            return;
        }
        await drawGraphics(idleStationIdItem());
        convertToSplit();
        return;
    }
    graphicsWanted = false;
    await clearBadge();
    if (getSettingsSnapshot().cg?.stationIdEnabled === false) await casparPlayoutService.clearBranding?.();
    pushCheckpoint('');
}

/// Nothing is on air but, perhaps, the engine's own fallback. Asks the engine: after
/// a relaunch Aether does not know yet. No answer counts as "a row is on air".
async function isEngineIdle(): Promise<boolean> {
    const live = await probeLayerOccupancy(CASPAR_LAYERS.live);
    // An Aether that opens again does not know of it, and the next take has to clear it.
    if (live === 'present') liveLayer.source.value ??= { by: 'row' };
    if (live !== 'empty') return false;
    if (isForkMode()) {
        const info = await invoke<ForkQueueInfo | null>('caspar_fork_probe', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.video }).catch(() => null);
        if (info) return !info.foreground || isFallbackTag(info.foreground.tag);
    }
    return await probeLayerOccupancy(CASPAR_LAYERS.video) === 'empty';
}

/// Desired-vs-actual reconciliation of the graphics layers on every connect.
/// A fresh engine has empty layers; the flags that say "the advisory template
/// is loaded" belonged to the engine that died, and trusting them made every
/// later compliance apply a `CG UPDATE` into nothing -- station ID and
/// advisories stayed off air until PlayOut was restarted.
async function reconcileGraphicsLayers(freshEngine: boolean): Promise<{ isBadgeUnknown: boolean }> {
    const badge = await probePage(badgePage.layer);
    const logo = await probePage(logoPage.layer);
    // Pages that run are updated in place from now on (no reload, no blink),
    // including after a PlayOut restart against an engine that kept running.
    const before = graphicsMode;
    const found = pagesAfterConnect(
        // Still no answer about 30: what the Aether before this one had there.
        { mode: graphicsMode, logoLoaded: logoPage.loaded || (hadLogoPage && !freshEngine), badgeLoaded: badgePage.loaded },
        { badge: badge.occupancy, logo: logo.occupancy, logoIsOurs: isLogoPage(logo.info) },
        freshEngine,
    );
    badgePage.loaded = found.badgeLoaded;
    logoPage.loaded = found.logoLoaded;
    hadLogoPage = false;
    setGraphicsMode(found.mode, 'its page runs in the engine');
    // It was not known until now, or the order was lost with the connection.
    if (logoPage.loaded && !(tagWanted.isSeen && tagWanted.isDone)) void sendTag();
    if (badge.occupancy === 'present' || found.logoLoaded) graphicsWanted = true;
    const isIdle = await isEngineIdle();
    // Both pages run, and the one on 32 may be of 3.x: it draws the logo whatever it is
    // told, when Aether went away while the logo moved to its own layer. Nobody can tell
    // from here, and with nothing on air it can simply be loaded again.
    if (found.logoLoaded && found.badgeLoaded && isIdle) forgetPage(badgePage);
    // The page on 32 was told to leave the logo to a page that is gone.
    const logoIsLost = before === 'split' && found.mode === 'combined';
    // A row on air that Aether does not know yet brings its own graphics when it is adopted.
    const isKnown = isIdle || isCasparPlaying.value;
    if ((isGraphicsMissing() && isKnown) || logoIsLost) {
        console.info('[CasparCG] Restoring the station-ID and advisory pages');
        try {
            await casparPlayoutService.applyComplianceForItem?.(itemForGraphics());
        } catch (error) {
            console.warn('[CasparCG] Failed to restore the advisory template', error);
        }
    }

    await restoreCrawl(freshEngine);
    return { isBadgeUnknown: badge.occupancy === 'unknown' && !isIdle };
}

/**
 * The crawl does not belong to a row: no `ONAIR` line and no graphics page brings it back. After a
 * connect, and after the engine restarted under a connected session.
 */
async function restoreCrawl(isFreshEngine: boolean): Promise<void> {
    if (!getSettingsSnapshot().cgCrawlActive) return;
    const crawl = await probeLayerOccupancy(CASPAR_LAYERS.crawl);
    const settings = getSettingsSnapshot();
    // Switched off while the engine answered.
    if (!settings.cgCrawlActive) return;
    if (crawl === 'empty' || (isFreshEngine && crawl !== 'present')) {
        console.info('[CasparCG] Restoring the crawl on layer', CASPAR_LAYERS.crawl);
        crawlTold = crawlPayload(settings);
        await invoke('caspar_cg_add', {
            channel: PROGRAM_CHANNEL,
            layer: CASPAR_LAYERS.crawl,
            template: settings.cgCrawlTemplate || 'playout/crawl',
            play: true,
            data: crawlTold
        }).catch((error: unknown) => console.warn('[CasparCG] Failed to restore the crawl', error));
    }
    // It was on air before this Aether opened, with the settings as they were saved.
    crawlTold ??= crawlPayload(settings);
}

/// The graphics of the bar (36 to 38) belong to Rust (`graphics/air.rs`), which puts back what a new
/// engine does not have and follows a badge that moved. Nothing here waits for them.
function reconcileBarGraphics(): void {
    invoke('graphics_reconcile').catch((error) => console.warn('[CasparCG] The graphics of the bar were not checked', error));
}

/// Not awaited: the picture must not wait for them to leave. With the engine away they are
/// forgotten, and a reconnect does not bring them back.
function lowerBarGraphics(): void {
    invoke('graphics_all_down', { stop: true }).catch((error) => console.warn('[CasparCG] The graphics of the bar did not come down', error));
}

/// Release the interrupted playback without touching the engine (nothing of
/// it is on air any more): the channel stays on its restored graphics.
async function releaseInterruptedPlayback(reason: string) {
    playToken += 1;
    invalidatePreloads();
    activeGuard.clear();
    playbackCoordinator.stop(reason);
    isCasparPlaying.value = false;
    currentCasparDurationMs.value = 0;
    claimCurrentKey(null);
    updateDisplayedTime(0);
    clearPlaybackState();
    await invoke('caspar_clear_playback').catch(() => {});
    await invoke('caspar_set_playback_paused', { paused: false }).catch(() => {});
    onAdvanceCallback?.(null);
}

/// Put the channel back the way it was when the engine was lost.
async function runEngineRecovery(loss: EngineLossSnapshot) {
    if (recoveryInFlight) return;
    recoveryInFlight = true;
    const epoch = recoveryEpoch;
    try {
        await wait(ENGINE_SETTLE_MS);
        if (epoch !== recoveryEpoch) return;
        if (!isCasparConnected.value) {
            // Lost again before we could act: the next handshake retries.
            engineLoss = engineLoss ?? loss;
            return;
        }
        if (isCasparPlaying.value) {
            setEngineRecovery('restored', 'The operator took an item during the outage; automatic resume skipped');
            return;
        }

        const store = useRundownStore();
        if (!queueContainsKey(queuedItems, loss.key)) {
            const playlist = store.playlists.find((pl) => pl.items.some((it) => it.id === loss.key));
            const items = playlist?.items ?? store.onAirPlaylist?.items ?? store.activeItems;
            if (items?.length) queuedItems = items.map((i: any) => ({ ...i }));
        }

        const settings = getSettingsSnapshot();
        const plan = planEngineRecovery(
            loss,
            queuedItems.map((it) => {
                const live = findLiveItemById(queueKey(it)) ?? it;
                return { id: queueKey(it), type: live.type, ingestorStatus: live.ingestorStatus };
            }),
            { autoResume: settings.autoResumeAfterRestart !== false }
        );

        const interrupted = queuedItems.find((it) => queueKey(it) === loss.key);
        const interruptedName = interrupted?.filename || loss.key;
        if (plan.kind === 'hold') {
            await releaseInterruptedPlayback('engine recovery: hold');
            setEngineRecovery('held', `CasparCG is back. "${interruptedName}" was not resumed: ${plan.reason}`, {
                itemId: loss.key,
                filename: interrupted?.filename ?? null,
                positionMs: loss.positionMs,
            });
            return;
        }

        const target = queuedItems[plan.index]!;
        const targetKey = queueKey(target);
        const seekMs = plan.kind === 'resume' ? plan.seekMs : 0;
        const targetName = target.filename || targetKey;
        const [pending, done] = plan.kind === 'resume'
            ? [`Resuming "${targetName}" at ${formatTimecode(seekMs)}`, `Resumed "${targetName}" at ${formatTimecode(seekMs)}`]
            : [`"${interruptedName}" had finished; taking "${targetName}"`, `"${interruptedName}" had finished; took "${targetName}"`];
        setEngineRecovery('restoring', pending, {
            itemId: targetKey,
            filename: target.filename ?? null,
            positionMs: seekMs,
        });

        await casparPlayoutService.play([...queuedItems], plan.index, seekMs);

        if (isCasparPlaying.value && currentKey === targetKey) {
            const downtimeS = ((Date.now() - loss.lostAt) / 1000).toFixed(1);
            setEngineRecovery('restored', `${done}; back on air after ${downtimeS} s`, {
                itemId: targetKey,
                filename: target.filename ?? null,
                positionMs: seekMs,
            });
        } else if (currentKey === targetKey || currentKey === null) {
            setEngineRecovery('failed', `CasparCG is back but "${targetName}" could not be played. Take an item manually.`, {
                itemId: targetKey,
                filename: target.filename ?? null,
            });
        }
    } catch (error) {
        console.error('[CasparCG] Engine recovery failed', error);
        setEngineRecovery('failed', `Recovery failed: ${String((error as any)?.message || error)}. Take an item manually.`);
    } finally {
        recoveryInFlight = false;
    }
}

const performHandshake = async () => {
    await ensureFeedbackListener();
    await sendRawCommandCore('INFO');
    await detectEngineMode();
    isCasparConnected.value = true;
    reconnectAttempt = 0;
    clearReconnectTimer();
    startHeartbeat();
    if (outageProbeTimer) {
        clearTimeout(outageProbeTimer);
        outageProbeTimer = null;
    }

    // Clear in-flight preloads and guard on reconnect
    invalidatePreloads();
    activeGuard.clear();

    // A fresh engine: the supervisor saw the process go, or the OSC clock
    // stayed silent since the loss (a surviving engine keeps sending OSC over
    // UDP while the AMCP socket is down).
    await ensureBootInfo();
    const freshEngine = engineRestartSuspected || (engineLoss != null && lastOscTickAtMs <= engineLoss.lostAt);
    engineRestartSuspected = false;
    engineExitObserved = false;
    const { isBadgeUnknown } = await reconcileGraphicsLayers(freshEngine);
    // What is off is of an Aether before this one, or its way back was lost with the connection.
    liveSound.look();
    reconcileBarGraphics();
    await synchronizeOnAirState();
    // What is on air was not one of our rows. A badge that may be there with it, and
    // that the engine did not answer about, is not replaced by an empty page.
    if (isGraphicsMissing() && (isCasparPlaying.value || !isBadgeUnknown)) await drawGraphics(itemForGraphics());
};

/// Schedule the post-reconnect crash-resume evaluation. A single timer per
/// reconnect cycle; token-guarded so a manual stop/take during the window
/// cancels it.
const scheduleResumeEvaluation = (isForcedServerRestart = false) => {
    if (resumeEvalTimer) clearTimeout(resumeEvalTimer);
    resumeEvalToken = playToken;
    resumeEvalTimer = setTimeout(() => {
        resumeEvalTimer = null;
        evaluateResume(isForcedServerRestart).catch((error) => {
            console.warn('[CasparCG] Resume evaluation failed', error);
        });
    }, RESUME_EVAL_DELAY_MS);
};

/// Decide what to do when layer 10 is empty after a (re)connect and no engine
/// loss was recorded:
/// - PlayOut still believes a clip is on air but the OSC clock is silent: the
///   engine restarted faster than the outage probe could see -> recover.
/// - PlayOut was (re)started with nothing on air: resume from the persisted
///   snapshot, if there is one and resume is enabled.
const evaluateResume = async (isForcedServerRestart = false) => {
    if (resumeInFlight) return;
    resumeInFlight = true;
    try {
        if (isCasparPlaying.value && currentKey != null) {
            if (!isForcedServerRestart && !engineLooksDead()) {
                console.info('[CasparCG] OSC ticks survived the transport drop — no resume needed.');
                return;
            }
            enterEngineOutage('the engine restarted');
            const loss = engineLoss;
            engineLoss = null;
            if (loss) await runEngineRecovery(loss);
            return;
        }

        const settings = useSettingsStore();
        if (settings.autoResumeAfterRestart === false) return;
        // Rust checkpoints on-air state (recovery.rs); the relaunch offer has
        // already handled it. The localStorage snapshot is for older binaries.
        if (rustCheckpointAvailable) return;

        const state = loadPlaybackState();
        if (!state || state.paused) return;

        const key = state.itemId || state.uuid;
        const positionMs = (state.positionMs != null && !isNaN(state.positionMs))
            ? Math.max(0, Math.min(state.durationMs, state.positionMs))
            : Math.max(0, Date.now() - state.startTimestamp);
        console.warn(`[CasparCG] Resuming "${state.path || key}" from the persisted snapshot at ${(positionMs / 1000).toFixed(1)}s.`);
        await runEngineRecovery({
            key,
            positionMs,
            durationMs: state.durationMs,
            lostAt: state.updatedAt ?? state.startTimestamp,
            graphicsOnAir: graphicsWanted,
            crawlOnAir: !!settings.cgCrawlActive,
        });
    } finally {
        resumeInFlight = false;
        wasPlayingOnDisconnect = false;
    }
};

const runReconnectAttempt = async (foreground: boolean) => {
    if (reconnectInFlight) return reconnectInFlight;

    reconnectInFlight = (async () => {
        const attempts = foreground ? RECONNECT_FOREGROUND_ATTEMPTS : 1;
        let lastError: unknown;

        for (let attempt = 0; attempt < attempts; attempt += 1) {
            try {
                stopHeartbeat();
                await performHandshake();
                return;
            } catch (error) {
                lastError = error;
                isCasparConnected.value = false;
                if (foreground && attempt < attempts - 1) {
                    const delay = Math.min(
                        RECONNECT_BASE_DELAY_MS * 2 ** attempt + jitter(),
                        RECONNECT_MAX_DELAY_MS
                    );
                    await wait(Math.max(RECONNECT_BASE_DELAY_MS, delay));
                }
            }
        }

        throw lastError;
    })().finally(() => {
        reconnectInFlight = null;
        if (!isCasparConnected.value && reconnectRequested) {
            scheduleReconnect();
        }
    });

    return reconnectInFlight;
};

function scheduleReconnect() {
    if (!reconnectRequested || reconnectTimer || reconnectInFlight) return;
    const baseDelay = reconnectAttempt === 0
        ? RECONNECT_BASE_DELAY_MS
        : Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    const delay = Math.max(RECONNECT_BASE_DELAY_MS, baseDelay + jitter());
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        reconnectAttempt += 1;
        runReconnectAttempt(false).catch((error) => {
            console.warn('[CasparCG] Reconnect attempt failed', error);
        });
    }, delay);
}

async function sendRawCommand(cmd: string): Promise<string> {
    return followReply(cmd, sendRawCommandCore(cmd));
}

/** What the answer to a command says about the connection. */
async function followReply(cmd: string, reply: Promise<string>): Promise<string> {
    try {
        const response = await reply;
        if (!isCasparConnected.value) {
            isCasparConnected.value = true;
            reconnectAttempt = 0;
            clearReconnectTimer();
            startHeartbeat();
        }
        return response;
    } catch (error) {
        const message = String(error || '');
        const isTransportError =
            /timed out|connect|econnreset|econnrefused|broken pipe|connection refused/i.test(message);
        if (isTransportError) {
            markDisconnected(`AMCP transport error: ${cmd.split(' ')[0] || 'UNKNOWN'}`, error);
        } else {
            console.warn(`[CasparCG] AMCP application error on ${cmd.split(' ')[0] || 'UNKNOWN'}:`, error);
        }
        throw error;
    }
}

async function preloadNextItemAt(
    index: number,
    token: number = playToken,
    retriesLeft = 6,
    delayMs = 500,
    preloadToken: number = preloadGeneration,
    gate: PreloadArmGate = 'await-first-frame'
) {
    // Fork mode: an untagged LOADBG AUTO would replace the tagged queue's
    // head. Every caller (take, advance, edit, adoption) refills the queue.
    if (isForkMode()) {
        scheduleForkSync();
        return;
    }
    const isStale = () => token !== playToken || preloadToken !== preloadGeneration;
    if (isStale()) return;
    if (index < 0 || index >= queuedItems.length) return;
    const snapshotItem = queuedItems[index];
    if (!snapshotItem || snapshotItem.type !== 'video') return;

    // Resolve the LIVE store item: the queue snapshot may carry zeroed/stale
    // trims from before the ingestor resolution ran (Bug A). Every retry
    // re-reads the live item so late-resolved trims are picked up.
    const item = findLiveItemById(queueKey(snapshotItem)) ?? snapshotItem;
    if (!item || item.type !== 'video' || item.ingestorStatus === 'error') return;

    // If item path is not resolved yet, or status is not ready, retry with
    // exponential-ish backoff (~500, 750, 1125, 1687, 2531, 3896ms ~= 10.5s
    // total) so late-added ingestor assets still get preloaded. Log on final
    // give-up instead of silently dropping the preload - a dropped preload
    // causes a cold-play black cut when the AUTO trigger fires unprepared.
    // The retry is token-guarded: a manual take or new play during the
    // backoff invalidates the pending preload (a stale LOADBG AUTO would
    // auto-transition onto the wrong clip).
    if (!item.path || item.ingestorStatus !== 'ready') {
        if (retriesLeft > 0) {
            const nextDelay = Math.round(delayMs * 1.5);
            setTimeout(() => {
                if (isStale()) return;
                preloadNextItemAt(index, token, retriesLeft - 1, nextDelay, preloadToken, gate).catch(() => {});
            }, delayMs);
        } else {
            console.warn(`[CasparCG] preloadNextItemAt gave up after retries for item ${item.filename || item.id}`);
            invoke('push_diagnostic_log', {
                level: 'error',
                scope: 'caspar-playout',
                message: `preload failed for ${item.filename || item.id}: path or ingestor status not ready after retries`
            }).catch(() => {});
            // Audit F-4: a dropped preload used to be a log line only. The
            // next AUTO fires cold and the operator gets a black cut with no
            // warning. Mark the row so the rundown shows it is not armed.
            try {
                const store = useRundownStore();
                if (item.ingestorStatus !== 'missing') {
                    store.updateItem(item.id, { ingestorStatus: 'error' });
                }
            } catch (storeError) {
                console.warn('[CasparCG] Could not flag un-armed preload row', storeError);
            }
            emit('playout://preload-failed', {
                itemId: item.id,
                filename: item.filename ?? null
            }).catch(() => {});
        }
        return;
    }

    // Incident 2026-09-23: a rundown edit re-armed the background (via
    // refreshQueue) in the ~50 ms between a natural advance claiming B and B
    // actually reaching air. A was still on air with B in the background, so
    // LOADBG C … AUTO replaced B and CasparCG cut A -> C, skipping B. Layer 10
    // has one background slot, and only the clip that has proved it is
    // rendering on air may have its successor loaded behind it. This is the
    // one chokepoint for every rundown-driven LOADBG AUTO, whoever calls it.
    if (gate === 'await-first-frame' && !isOnAirLiveSource()) {
        const onAirKey = currentKey;
        if (!onAirKey) return;
        const confirmed = await waitForOnAirFirstFrame(onAirKey, PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS);
        if (isStale() || currentKey !== onAirKey) return;
        if (!confirmed) {
            // Arming now could overwrite a background that has not reached
            // air yet. Withhold it: the advance then takes the explicit PLAY
            // path (a clean cut) instead of skipping a clip.
            console.warn(`[CasparCG] AUTO preload of ${item.filename || item.id} withheld: on-air clip ${onAirKey} never confirmed its first frame.`);
            invoke('push_diagnostic_log', {
                level: 'warn',
                scope: 'caspar-playout',
                message: `AUTO preload of ${item.filename || item.id} withheld: on-air clip ${onAirKey} did not confirm its first frame within ${PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS} ms`
            }).catch(() => {});
            return;
        }
    }

    const key = queueKey(item);
    const liveItem = findLiveItemById(key) ?? item;
    if (liveItem.type !== 'video' || !liveItem.path || liveItem.ingestorStatus !== 'ready') return;
    // A waiting rundown-edit preload and the advance path's own preload are
    // released by the same confirmation. The second must not reload a
    // background that is already armed with the same clip and trim.
    if (preloadedKeys.has(key) && preloadMatchesItem(key, liveItem)) return;
    if (preloadInFlight && preloadInFlight.key === key && preloadInFlight.generation === preloadGeneration) return;

    const inFlight = { key, generation: preloadGeneration };
    preloadInFlight = inFlight;
    try {
        const hydrated = hydratePlayoutItem(liveItem);
        // Pre-send stale guard: the caller also checks the token after
        // dispatch, but by then the LOADBG may already be on the wire after a
        // newer take()/play() (Bug B). Passing the guard into dispatchLoadbg
        // aborts the send itself.
        const result = await dispatchLoadbg(hydrated, PROGRAM_CHANNEL, CASPAR_LAYERS.video, true, isStale);
        if (result === null) return;
        if (!isStale()) {
            preloadedKeys.add(key);
            preloadedFingerprints.set(key, {
                trimInMs: hydrated.trim_in_ms,
                trimOutMs: hydrated.trim_out_ms,
                path: hydrated.path
            });
        }
    } catch (error) {
        console.warn('[CasparCG] Failed to preload next item', item.filename, error);
    } finally {
        if (preloadInFlight === inFlight) preloadInFlight = null;
    }
}

/// Arm the successor after the caller has already applied the first-frame
/// gate (take, natural advance, live) and its own timeout policy.
function preloadNextItemAfterVerifiedStart(index: number, token: number) {
    return preloadNextItemAt(index, token, 6, 500, preloadGeneration, 'verified-by-caller');
}

/// Play a single queued item by its array index. Registers it with the Rust
/// state machine (uuid + duration) so Rust owns the advance. No JS advance timer
/// is set — advance fires from `caspar://advance` (OSC EOF or watchdog deadline).
async function playItemAt(index: number, token: number, isManual: boolean = false, isAsked = isManual) {
    try {
        const snapshotItem = queuedItems[index];
        if (!snapshotItem || token !== playToken) return;
        const order = liveOrders;

        // Prefer the LIVE store item: the snapshot may carry zeroed trims
        // (Bug A). Falls back to the snapshot when the store no longer has it.
        const item = findLiveItemById(queueKey(snapshotItem)) ?? snapshotItem;

        // Consume the crash-resume seek offset atomically at the top so a
        // failed dispatch below can never leak it into the next item.
        const resumeSeekMs = pendingResumeSeekMs;
        pendingResumeSeekMs = 0;
        const returningSince = returningLiveSince;
        returningLiveSince = null;

        // Skip items with error status immediately. Skip by index: re-running
        // advanceNext() from the unchanged currentKey picked this same row
        // again, every 100 ms, for as long as it stayed flagged -- and took it
        // the moment the library reconcile set it back to ready.
        if (item.ingestorStatus === 'error') {
            console.warn(`[CasparCG] Skipping item ${item.filename} because it is flagged with error status.`);
            if (index + 1 < queuedItems.length) {
                await playItemAt(index + 1, token, isManual, isAsked);
            } else {
                await endRundown();
            }
            return;
        }

        assertIngestorReady(item);

        // Claim the current key SYNCHRONOUSLY, before `ensureItemDurationMs`
        // (which can take ~1s doing CLS/INFO queries). If a stale advance from
        // the previous item's EOF fires while duration is resolving, it would
        // otherwise see the OLD currentKey, pass the guard and take us to the
        // wrong next item (plan §1.4).
        const key = queueKey(item);
        claimCurrentKey(key);
        if (resumeSeekMs > 0) onAirResumeOffset = { key, offsetMs: resumeSeekMs };
        const durationMs = await ensureItemDurationMs(item);
        // A take()/play()/advance during duration resolution invalidates this
        // play request — abort before any side effect (plan §1.4).
        if (token !== playToken) return;

        onAdvanceCallback?.(key);
        const forkVideo = isForkMode() && item.type !== 'live';
        let drawUntilOpen: ((isWanted: () => boolean) => Promise<void>) | null = null;
        if (!forkVideo) {
            await letStopClearFirst();
            if (token !== playToken) return;
            if (isForkMode()) await clearTheWayForLive(() => token !== playToken);
            if (token !== playToken) return;
            isLiveRatingLost = false;
            // Without its page the rating is loaded before the source opens: that takes longer than a frame.
            if (isForkMode() && arePagesLoaded()) drawUntilOpen = await ratingUntilLiveOpens();
            else if (!await applyComplianceForPlayback(item, token)) return;
            if (token !== playToken) return;
        }

        // Synchronously persist playback state immediately at dispatch start
        savePlaybackState(key, Date.now() - resumeSeekMs, durationMs, {
            itemId: item.id,
            path: item.path,
            trimInMs: (item as any)?.trim_in_ms,
            trimOutMs: (item as any)?.trim_out_ms,
            positionMs: resumeSeekMs,
            updatedAt: Date.now(),
            channelOutputRateHz: getSettingsSnapshot().playoutProfile === 'PAL_1080P25' ? 25 : 50,
        });

        const store = useRundownStore();

        if (item.type === 'live') {
            const liveCommand = buildLiveCommand(item.path);
            if (!liveCommand) {
                throw new Error('No CasparCG live source configured. Set a Live Input Source in Settings.');
            }
            activeGuard.clear();
            playStartTime.value = returningSince ?? Date.now();
            await liveLayer.clear();
            if (token !== playToken) return;
            await drawUntilOpen?.(() => token === playToken);
            if (token !== playToken) return;
            const isTakeWaiting = forkStartingTag !== null;
            try {
                await liveLayer.play(liveCommand, { by: 'row', item });
            } catch (error) {
                if (isForkMode() && isCasparConnected.value) await showFallbackInsteadOfLive(token);
                throw error;
            }
            if (token !== playToken) return;
            isOffAir = false;
            waitsForWayBack = null;
            searchToken = null;
            if (isForkMode()) {
                fallbackIsOver();
                try {
                    if (isTakeWaiting) await dropTakeUnderLive(token);
                    if (isLiveRatingLost) await drawLiveRow(item, liveSound.tag());
                } catch (error) {
                    // The source is up: the row is on air, and its time runs.
                    forkFault(`The rating of the live row ${describeForkItem(item)} could not be drawn: ${String((error as any)?.message || error)}`, 'error');
                }
                if (token !== playToken) return;
            }
            isCasparPlaying.value = true;
            consecutiveSkips = 0;
            updateDisplayedTime(returningSince === null ? 0 : Date.now() - returningSince);
            currentCasparDurationMs.value = durationMs;

            store.startPlaybackProgressTimer(item.id, durationMs, playStartTime.value);

            await invoke('caspar_register_playback', {
                uuid: key,
                durationMs,
                expectedOutPointMs: durationMs,
                currentPath: '',
                nextPath: null,
                trimInMs: 0,
                playGeneration: token
            }).catch((e: any) => {
                console.warn('[CasparCG] Failed to register live playback', e);
            });
            pushCheckpoint('take-live');

            if (isForkMode()) {
                // The engine does not time layer 20. The next take clears it
                // on its own first frame (ONAIR CLEAR 1-20).
                fenceForkNaturalCuts();
                forkForegroundTag = null;
                if (durationMs > 0) {
                    forkLiveTimer = setTimeout(() => {
                        forkLiveTimer = null;
                        if (token !== playToken || currentKey !== key) return;
                        advanceNext(true, key).catch((error) => console.error('[CasparCG] live row advance failed', error));
                    }, returningSince === null ? durationMs : Math.max(0, returningSince + durationMs - Date.now()));
                }
                return;
            }

            await preloadNextItemAfterVerifiedStart(index + 1, token);
            return;
        }

        // Our engine takes it off on the first frame of the clip.
        if (liveLayer.last() && !isForkMode()) await liveLayer.clear();

        const nextItem = queuedItems[index + 1];
        let nextPath: string | null = null;
        if (nextItem && nextItem.type === 'video') {
            const nextRawPath = nextItem.path || nextItem.shortPath;
            try {
                const settings = useSettingsStore();
                nextPath = await invoke<string>('prepare_caspar_media_path', {
                    path: nextRawPath,
                    mediaRoot: settings.localMediaPath || '',
                    advertisedRoot: getAdvertisedMediaRoot() || null
                });
                nextPath = nextPath.replace(/\\/g, '/').replace(/"/g, '');
            } catch (e) {
                console.warn('[CasparCG] Failed to prepare next path:', e);
                nextPath = nextRawPath.replace(/\\/g, '/').replace(/"/g, '');
            }
        }
        if (token !== playToken) return;

        activeGuard.clear();
        playStartTime.value = Date.now();

        // Hydrate the item
        const hydrated = hydratePlayoutItem(item);

        // Zero the elapsed timer / playhead BEFORE dispatching PLAY so the old
        // clip's position cannot bleed into the new clip's UI during the
        // dispatch window (same state-leak fix as take()).
        updateDisplayedTime(0);
        currentCasparDurationMs.value = 0;
        store.stopPlaybackProgressTimer();

        if (forkVideo) {
            // The clock, the progress bar and the checkpoint start on the
            // take's `onair` event; the queue behind it fills at once
            // (`EXPECT` counts a starting take as the foreground).
            const record = await whileTaking(token, (hold) => {
                hold.isAutomatic = !isAsked;
                return forkTakeWithRetry(item, resumeSeekMs, () => token !== playToken, hold);
            }, order);
            if (!record || token !== playToken) return;
            isCasparPlaying.value = true;
            consecutiveSkips = 0;
            currentCasparDurationMs.value = record.durationMs + resumeSeekMs;
            scheduleForkSync();
            return;
        }

        // Register the first-frame waiter BEFORE dispatch: Rust emits the
        // confirmation once it sees a /file/time sample inside the new clip's
        // reset window, which can happen during the registration IPC.
        const firstFrameConfirmation = waitForPositionConfirmation(key, PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS);

        // Dispatch frame-accurate trim PLAY and register playback. On a
        // crash-resume the pending seek offset continues the clip where it
        // stopped (SEEK past the trim IN point, LENGTH = remaining frames).
        // Retried on transient failures so a metadata/connection race never
        // skips the clip to the next item.
        const dispatchResult = await dispatchPlayWithRetry(
            hydrated,
            PROGRAM_CHANNEL,
            CASPAR_LAYERS.video,
            nextPath,
            resumeSeekMs,
            token
        );
        if (dispatchResult === null) return; // superseded by a newer take()/play()
        if (token !== playToken) return;

        isCasparPlaying.value = true;
        consecutiveSkips = 0;
        // A crash-resume dispatch returns the remaining length; the clock and
        // the progress bar show the whole item, continuing from the resume point.
        updateDisplayedTime(resumeSeekMs);
        currentCasparDurationMs.value = dispatchResult.durationMs + resumeSeekMs;

        // Register play start with our end-guard
        registerPlayStart(hydrated.id, dispatchResult.durationMs);

        // Snapshot wall-clock AFTER async dispatch so the first rAF tick does
        // not include the 50-200ms IPC gap. Matches the natural advance path
        // pattern (progressStartTime captured after all async prepare work).
        const progressStartTime = Date.now();
        store.startPlaybackProgressTimer(hydrated.id, dispatchResult.durationMs + resumeSeekMs, progressStartTime - resumeSeekMs);
        pushCheckpoint(resumeSeekMs > 0 ? 'resume' : 'take');

        // Arm the next clip only after CasparCG proves the clip we just PLAYed
        // has rendered a frame. Issuing LOADBG … AUTO earlier lets CasparCG's
        // first-tick AUTO check fire against a producer whose frame counter has
        // not started (SEEK > 0 makes it wrap around), which puts the NEXT clip
        // on air instead of the one the operator took (incident 2026-09-18).
        // A timeout still arms the preload: after 1.5 s of playback the race
        // window is long closed and a missing preload would mean a cold cut.
        // Audit F-5 / E-9: the 60-150 ms OSC window this gate was sized against
        // was measured on an emulated x64 CasparCG with a software GL path, on
        // a Windows-on-ARM box. Nothing may be tuned to those numbers. Record
        // the window this machine actually produces, on every take, so the
        // threshold can be set from measurements taken on the broadcast machine
        // rather than from the ones in the audit. The behaviour is unchanged.
        const confirmationWaitStart = Date.now();
        const firstFrameConfirmed = await firstFrameConfirmation;
        const confirmationWaitMs = Date.now() - confirmationWaitStart;
        invoke('push_diagnostic_log', {
            level: 'info',
            scope: 'caspar-timing',
            message: `first-frame confirmation for ${key}: ${firstFrameConfirmed ? 'confirmed' : 'TIMED OUT'} after ${confirmationWaitMs} ms (gate ${PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS} ms)`
        }).catch(() => {});
        if (token !== playToken) return;
        if (!firstFrameConfirmed) {
            console.warn('[CasparCG] First-frame confirmation timed out; arming the next clip anyway.');
            invoke('push_diagnostic_log', {
                level: 'warn',
                scope: 'caspar-playout',
                message: `First-frame confirmation for ${key} not received within ${PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS} ms; LOADBG AUTO armed on timeout`
            }).catch(() => {});
        }
        await preloadNextItemAfterVerifiedStart(index + 1, token);

        // Late-resolve duration if still unknown and re-register the deadline.
        // Pass the initial trim duration so the refresh can skip re-registration
        // when the watchdog was already armed correctly (the normal path for
        // all clips with known trim, including subclips).
        setTimeout(() => {
            if (token !== playToken) return;
            refreshCurrentProducerDuration(item, key, token, dispatchResult.durationMs).catch((error: any) => {
                console.warn('[CasparCG] Failed to refresh active producer duration', error);
                invoke('push_diagnostic_log', {
                    level: 'warn',
                    scope: 'caspar-playout',
                    message: `Failed to refresh active producer duration: ${error?.message || error}`
                }).catch(() => {});
            });
        }, 250);
    } catch (error: any) {
        console.error('[CasparCG] playItemAt error', error);
        
        const failure = classifyPlayoutFailure(error);
        const store = useRundownStore();
        const item = queuedItems[index];
        if (item && shouldFlagItemFailure(failure)) {
            store.updateItem(item.id, { ingestorStatus: 'error' });
        }

        invoke('push_diagnostic_log', {
            level: 'error',
            scope: 'caspar-playout',
            message: `Playout error at index ${index} (${item?.filename || 'unknown'}): ${failure.message}`
        }).catch(() => {});

        if (isManual && item) {
            manualTakeFailure.value = { itemId: item.id, filename: item.filename, message: failure.message };
            if (forkTakeInWork?.token === token) forkTakeInWork.hasFailed = true;
            return;
        }

        consecutiveSkips += 1;
        if (consecutiveSkips >= MAX_CONSECUTIVE_SKIPS) {
            // Audit F-4: this used to call `casparPlayoutService.stop()` and
            // return. The operator saw playback end with nothing in the UI
            // saying why, and the STOP itself tore down the channel -- an
            // avoidable second fault on top of the first. The halt is now
            // announced with the reason and the items that failed, and the
            // channel is left exactly as it is: whatever is on air stays on
            // air, and the operator decides what to take next.
            console.error(`[CasparCG] ${MAX_CONSECUTIVE_SKIPS} consecutive playout errors - halting automatic advance.`);
            invoke('push_diagnostic_log', {
                level: 'error',
                scope: 'caspar-playout',
                message: `Halting automatic advance: ${MAX_CONSECUTIVE_SKIPS} consecutive playout errors. Last failure at index ${index} (${item?.filename || 'unknown'}): ${failure.message}`
            }).catch(() => {});
            emit('playout://halted', {
                consecutiveSkips,
                reason: failure.message,
                itemId: item?.id ?? null,
                filename: item?.filename ?? null
            }).catch((e) => {
                console.warn('[CasparCG] Failed to emit playout://halted event', e);
            });
            return;
        }

        // Automatically trigger advanceNext(false) only for natural advance
        // failures. Audit F-4: the delay was 200 ms, which turned a rundown of
        // dead rows into a burst of failed TAKEs faster than the operator or
        // the log could follow. One second per skip keeps the sequence
        // readable and gives a transient fault (a share reconnecting, a
        // sidecar still being written) time to clear.
        setTimeout(() => {
            // The operator may have taken something in that second, or before it.
            if (token !== playToken) return;
            // After Skip or the way back it is still what the operator asked for.
            advanceNext(false, null, isAsked).catch(err => {
                console.error('[CasparCG] auto skip failed', err);
            });
        }, INTER_SKIP_DELAY_MS);
    }
}

/// Advance to the next queued item by re-resolving the current key's position in
/// the (possibly reordered) queue. Identity-based, so edits mid-playback cannot
/// advance the wrong item (plan §2.2 / §A fix).
async function advanceToNext(token: number, natural: boolean, isAsked: boolean) {
    if (token !== playToken) return;
    if (advanceInFlight) return;
    advanceInFlight = true;

    // Set playStartTime synchronously at the very top of the transition
    playStartTime.value = Date.now();

    // Clear previous clip's guard state synchronously
    if (currentKey) {
        activeGuard.delete(currentKey);
    }

    try {
        playToken += 1;
        // The transition runs under its own token: any take()/play()/new
        // advance during the awaits below bumps playToken and aborts this
        // transition (plan §1.4 — manual takes must never be clobbered by an
        // in-flight natural advance).
        const transitionToken = playToken;
        if (searchToken === token) searchToken = transitionToken;

        if (currentKey == null) {
            await endRundown();
            return;
        }

        const currentIndex = queuedItems.findIndex((it) => queueKey(it) === currentKey);
        if (currentIndex === -1) {
            // The current item is no longer in the queue snapshot (queue was
            // rebuilt or cleared mid-playback). End instead of wrapping
            // around to queuedItems[0] — the old behavior preloaded and then
            // played the WRONG first row when the queue context changed.
            await endRundown();
            return;
        }
        const nextIndex = currentIndex + 1;

        if (nextIndex >= queuedItems.length) {
            await endRundown();
            return;
        }

        const currentItem = queuedItems[currentIndex];
        const nextItem = queuedItems[nextIndex];
        if (!nextItem) {
            await endRundown();
            return;
        }

        const nextKey = nextItem ? queueKey(nextItem) : '';
        // Prefer the LIVE store item for the next clip: the queue snapshot may
        // carry zeroed trims, and the LOADBG that is about to fire (or already
        // fired) was built from the live item at preload time. Hydrating both
        // sides from the same live source makes the fingerprint check below
        // meaningful (Bug A).
        const liveNextItem = findLiveItemById(nextKey) ?? nextItem;
        const preloadMatches = preloadMatchesItem(nextKey, liveNextItem);

        // Only take the natural (no-PLAY) path when the next clip was
        // successfully preloaded via LOADBG AUTO **with the trim the live
        // item now carries**. If the preload failed (ingestor not ready, path
        // unresolved) or its trim fingerprint no longer matches (trim resolved
        // or edited after the preload), the AUTO transition would play from
        // frame 0 / the wrong window — fall through to playItemAt, which sends
        // an explicit PLAY with the correct SEEK/LENGTH.
        const isNaturalVideoTransition =
            !isForkMode() &&
            natural &&
            currentItem &&
            currentItem.type === 'video' &&
            nextItem &&
            nextItem.type === 'video' &&
            preloadedKeys.has(nextKey) &&
            preloadMatches;

        if (isNaturalVideoTransition && nextItem) {
            preloadedKeys.delete(nextKey);
            preloadedFingerprints.delete(nextKey);
            if (liveNextItem.ingestorStatus === 'error') {
                console.warn(`[CasparCG] Skipping item ${liveNextItem.filename} on natural advance because it is flagged with error status.`);
                setTimeout(() => {
                    advanceNext(false).catch(() => {});
                }, 100);
                return;
            }

            try {
                assertIngestorReady(liveNextItem);
                const key = queueKey(liveNextItem);

                // Resolve duration before hydrating so the hydrator doesn't
                // fabricate a fake clip for an unresolved item. This mirrors
                // playItemAt (which calls ensureItemDurationMs). Without it, a
                // next item with duration_ms=0 hydrates to a 0/2000ms sentinel
                // and plays as a 2-second phantom clip.
                await ensureItemDurationMs(liveNextItem);
                if (transitionToken !== playToken) return;

                // Hydrate the next item (from the LIVE item — freshest trims)
                const hydrated = hydratePlayoutItem(liveNextItem);

                // Call compute_frame_trim to get frame-accurate values
                const trim = await invoke<FrameTrimResult>('compute_frame_trim', {
                    path: hydrated.path,
                    trimInMs: hydrated.trim_in_ms,
                    trimOutMs: hydrated.trim_out_ms
                });
                if (transitionToken !== playToken) return;

                // Calculate precise expected duration. OSC position is
                // relative to the trim start (the producer is SEEK'd), so
                // expectedOutMs must be the content duration — NOT the
                // absolute trim_in_ms + durationMs. The old absolute value
                // set the advance threshold beyond the clip end, freezing the
                // rundown on any trimmed clip on a natural video transition.
                const durationMs = computeDurationMsFromTrim(trim, hydrated.id);
                const expectedOutMs = durationMs;

                claimCurrentKey(key);
                const store = useRundownStore();
                store.stopPlaybackProgressTimer();
                onAdvanceCallback?.(key);
                if (!await applyComplianceForPlayback(liveNextItem, transitionToken)) return;

                updateDisplayedTime(0);
                currentCasparDurationMs.value = durationMs;

                activeGuard.clear();

                // Snapshot wall-clock now, AFTER the async trim/path work.
                // playStartTime.value (set at fn top) stays for ETA computation;
                // this local timestamp goes to the progress timer so the first
                // rAF tick doesn't include the transition gap.
                const progressStartTime = Date.now();

                // Prepare paths for registration
                const nextItemPath = (await prepareCasparMediaPath(hydrated.path)).replace(/\\/g, '/').replace(/"/g, '');
                if (transitionToken !== playToken) return;

                const nextNextItem = queuedItems[nextIndex + 1];
                let nextNextPath: string | null = null;
                if (nextNextItem && nextNextItem.type === 'video') {
                    const nextNextRawPath = nextNextItem.path || nextNextItem.shortPath;
                    try {
                        const settings = useSettingsStore();
                        nextNextPath = await invoke<string>('prepare_caspar_media_path', {
                            path: nextNextRawPath,
                            mediaRoot: settings.localMediaPath || '',
                            advertisedRoot: getAdvertisedMediaRoot() || null
                        });
                        nextNextPath = nextNextPath.replace(/\\/g, '/').replace(/"/g, '');
                    } catch (e) {
                        nextNextPath = nextNextRawPath.replace(/\\/g, '/').replace(/"/g, '');
                    }
                }
                if (transitionToken !== playToken) return;

                // Arms the Rust state machine BEFORE the JS progress timer:
                // if caspar_register_playback fails, we won't have a running
                // timer with no watchdog. The register .catch logs but doesn't
                // throw; a register failure here is non-fatal for the timer
                // since the OSC EOF advance + endGuard still work.
                // Register the waiter first: a path-switch advance can mean
                // the next clip is already on air, and its confirmation event
                // may be emitted during the registration IPC round-trip.
                const foregroundConfirmation = waitForForegroundConfirmation(key, 1500);
                const firstFrameConfirmation = waitForPositionConfirmation(key, PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS);
                await invoke('caspar_register_playback', {
                    uuid: key,
                    durationMs: durationMs,
                    expectedOutPointMs: expectedOutMs,
                    currentPath: nextItemPath,
                    nextPath: nextNextPath,
                    trimInMs: hydrated.trim_in_ms || 0,
                    playGeneration: transitionToken
                }).catch((e: any) => {
                    console.warn('[CasparCG] Failed to register playback on natural advance', e);
                });
                if (transitionToken !== playToken) return;

                // Register with our end-guard and start the progress timer
                // ONLY after the Rust watchdog is armed.
                registerPlayStart(hydrated.id, durationMs);
                store.startPlaybackProgressTimer(hydrated.id, durationMs, progressStartTime);
                pushCheckpoint('advance');

                // Do not overwrite the current item's LOADBG background until
                // OSC proves it has become foreground. This preserves B when
                // A -> B is natural: issuing LOADBG C while B is still only
                // background would replace B and skip it entirely. A timeout
                // leaves the next transition to the guarded hard-PLAY fallback
                // rather than guessing that it is safe to overwrite hardware.
                // Prefer first-frame proof (a /file/time sample inside the new
                // clip's window) over the path-only confirmation, so the next
                // LOADBG cannot land in CasparCG's first-tick AUTO window either.
                // The path confirmation stays as the fallback, preserving the
                // previous behaviour when the position window is never seen.
                const firstFrameConfirmed = await firstFrameConfirmation;
                const safeToArm = firstFrameConfirmed || await foregroundConfirmation;
                if (safeToArm && transitionToken === playToken) {
                    await preloadNextItemAfterVerifiedStart(nextIndex + 1, transitionToken);
                } else if (transitionToken === playToken) {
                    console.warn('[CasparCG] Foreground confirmation timed out; AUTO preload remains disarmed until the next verified transition.');
                }

                setTimeout(() => {
                    const currentPlayToken = playToken;
                    refreshCurrentProducerDuration(liveNextItem, key, currentPlayToken, durationMs).catch((error: any) => {
                        console.warn('[CasparCG] Failed to refresh active producer duration', error);
                    });
                }, 250);
            } catch (error: any) {
                console.error('[CasparCG] advanceToNext natural error', error);
                const store = useRundownStore();
                store.stopPlaybackProgressTimer();
                store.updateItem(liveNextItem.id, { ingestorStatus: 'error' });
                setTimeout(() => {
                    advanceNext(false).catch(() => {});
                }, 100);
            }
        } else {
            await playItemAt(nextIndex, playToken, false, isAsked);
        }
    } finally {
        advanceInFlight = false;
    }
}

/** `isAsked`: the operator wants it now, as with Skip. */
export async function advanceNext(natural = false, sourceUuid?: string | null, isAsked = false) {
    // Nothing advances while the engine is lost: an end-guard or watchdog
    // advance would PLAY into a dead server and skip through the rundown.
    if (engineLoss) return;
    if (natural) {
        // Every automatic transition is ownership-fenced by the item that was
        // actually on air. The Rust listener already performs this check, but
        // the end-guard and recovery paths also call this public function;
        // keeping the invariant here prevents an old guard callback from
        // advancing the item a producer has just manually taken.
        if (!sourceUuid || sourceUuid !== currentKey) {
            console.warn('[CasparCG] Ignoring stale natural advance for a non-current item.');
            return;
        }
        // UUID-keyed dedup: drop only a duplicate natural advance for the SAME
        // item inside the window (both the endGuard and the caspar://advance
        // listener can fire for one transition). Advances for different items
        // are NEVER dropped — the old time-window debounce froze the rundown
        // when a short clip's legitimate advance fell inside the window while
        // Rust had already latched advance_fired (plan §1.4).
        if (
            sourceUuid &&
            sourceUuid === lastAdvanceUuid &&
            Date.now() - lastAdvanceAt < ADVANCE_DEDUP_WINDOW_MS
        ) {
            console.warn('[CasparCG] Ignoring duplicate natural advance for the same item (deduped).');
            return;
        }
        lastAdvanceUuid = sourceUuid ?? null;
        lastAdvanceAt = Date.now();
    }

    const token = playToken;
    await advanceToNext(token, natural, isAsked);
}

export type QualifiedAdvanceEvent = {
    currentUuid: string | null;
    playGeneration: number;
    takeId: string;
    rundownItemId: string;
    playbackInstanceId: string;
    trimRevision: number;
    reason: string;
    observedPositionMs?: number;
    expectedDurationMs?: number;
    emittedAtMonotonicMs?: number;
};

export function assertPlaybackIntent(intent: PlaybackIntent): void {
    if (
        intent.playGeneration !== playbackCoordinator.playGeneration ||
        intent.takeId !== playbackCoordinator.activeIntent?.takeId
    ) {
        throw new Error(
            `Blocked playback command without current intent (intent gen=${intent.playGeneration}, active gen=${playbackCoordinator.playGeneration})`
        );
    }
}

export async function playItemWithIntent(
    item: PlayoutItem,
    intent: PlaybackIntent,
    requestToken: number = playToken
): Promise<boolean> {
    assertPlaybackIntent(intent);
    if (requestToken !== playToken) return false;
    const store = useRundownStore();
    manualTakeFailure.value = null;

    try {
        if (item.ingestorStatus === 'error') {
            throw new Error(`Cannot play item "${item.filename}" because it has an error status.`);
        }

        const key = queueKey(item);
        claimCurrentKey(key);

        let queueIndex = queuedItems.findIndex((it) => queueKey(it) === key);
        if (queueIndex === -1) {
            const fresh = store.getPlayableItems() as unknown as PlayoutItem[];
            if (fresh.some((it) => it.id === key)) {
                queuedItems = fresh.map((i: any) => ({ ...i }));
                queueIndex = queuedItems.findIndex((it) => queueKey(it) === key);
            }
        }

        const isForkClip = isForkMode() && item.type !== 'live';
        if (liveLayer.last() && !isForkClip) {
            await liveLayer.clear();
            if (requestToken !== playToken) return false;
        }

        const hydrated = hydratePlayoutItem(item);
        updateDisplayedTime(0);
        currentCasparDurationMs.value = 0;
        store.stopPlaybackProgressTimer();

        if (isForkClip) {
            assertPlaybackIntent(intent);
            const isStale = () => requestToken !== playToken
                || intent.playGeneration !== playbackCoordinator.playGeneration
                || intent.takeId !== playbackCoordinator.activeIntent?.takeId;
            const record = await whileTaking(requestToken, (hold) => forkTake(item, 0, isStale, hold));
            if (!record || isStale()) return false;
            const forkConfirmed = playbackCoordinator.confirmTake(
                intent.takeId,
                intent.playGeneration,
                PROGRAM_CHANNEL,
                CASPAR_LAYERS.video,
                store.getPlayableItems() as any
            );
            if (!forkConfirmed) return false;
            isCasparPlaying.value = true;
            currentCasparDurationMs.value = record.durationMs;
            onAdvanceCallback?.(key);
            scheduleForkSync();
            return true;
        }

        const nextQueueItem = queueIndex !== -1 ? queuedItems[queueIndex + 1] : null;
        let nextPath: string | null = null;
        if (nextQueueItem && nextQueueItem.type === 'video') {
            const nextRawPath = nextQueueItem.path || nextQueueItem.shortPath || '';
            if (nextRawPath) {
                try {
                    nextPath = (await invoke<string>('prepare_caspar_media_path', {
                        path: nextRawPath,
                        mediaRoot: getSettingsSnapshot().localMediaPath || '',
                        advertisedRoot: getAdvertisedMediaRoot() || null
                    })).replace(/\\/g, '/').replace(/"/g, '');
                } catch (e) {
                    nextPath = nextRawPath.replace(/\\/g, '/').replace(/"/g, '');
                }
            }
        }

        await letStopClearFirst();
        assertPlaybackIntent(intent);
        if (requestToken !== playToken) return false;

        const dispatchResult = await dispatchPlay(
            hydrated,
            PROGRAM_CHANNEL,
            CASPAR_LAYERS.video,
            nextPath,
            0,
            () => requestToken !== playToken
                || intent.playGeneration !== playbackCoordinator.playGeneration
                || intent.takeId !== playbackCoordinator.activeIntent?.takeId,
            {
                playGeneration: intent.playGeneration,
                takeId: intent.takeId,
                rundownItemId: intent.targetItemId,
                trimRevision: intent.rundownRevisionAtIntent
            },
            requestToken
        );

        if (
            dispatchResult === null
            || requestToken !== playToken
            || intent.playGeneration !== playbackCoordinator.playGeneration
        ) return false;

        const confirmed = playbackCoordinator.confirmTake(
            intent.takeId,
            intent.playGeneration,
            PROGRAM_CHANNEL,
            CASPAR_LAYERS.video,
            store.getPlayableItems() as any
        );

        if (!confirmed) return false;

        isCasparPlaying.value = true;
        currentCasparDurationMs.value = dispatchResult.durationMs;
        const progressStartTime = Date.now();
        registerPlayStart(hydrated.id, dispatchResult.durationMs);
        store.startPlaybackProgressTimer(hydrated.id, dispatchResult.durationMs, progressStartTime);
        updateDisplayedTime(0);
        pushCheckpoint('take');

        onAdvanceCallback?.(key);
        if (!await applyComplianceForPlayback(item, requestToken)) return false;

        if (queueIndex !== -1 && requestToken === playToken) {
            // Same first-frame gate as playItemAt: a LOADBG AUTO sent before
            // the clip just PLAYed has rendered lets CasparCG's first-tick
            // AUTO check put the next clip on air instead (incident
            // 2026-09-18). A direct PLAY leaves no background worth
            // protecting, so a timeout still arms rather than cold-cutting.
            const firstFrameConfirmed = await waitForOnAirFirstFrame(key, PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS);
            if (requestToken !== playToken || currentKey !== key) return true;
            if (!firstFrameConfirmed) {
                invoke('push_diagnostic_log', {
                    level: 'warn',
                    scope: 'caspar-playout',
                    message: `First-frame confirmation for ${key} not received within ${PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS} ms; LOADBG AUTO armed on timeout`
                }).catch(() => {});
            }
            await preloadNextItemAfterVerifiedStart(queueIndex + 1, requestToken);
        }

        return true;
    } catch (error: any) {
        console.error('[CasparCG] playItemWithIntent error', error);
        const failure = classifyPlayoutFailure(error);
        if (shouldFlagItemFailure(failure)) {
            store.updateItem(item.id, { ingestorStatus: 'error' });
        }
        invoke('push_diagnostic_log', {
            level: 'error',
            scope: 'caspar-playout',
            message: `Playout intent ${intent.takeId} ${failure.kind} failure for ${item.filename}: ${failure.message}`
        }).catch(() => {});
        if (forkTakeInWork?.token === requestToken) forkTakeInWork.hasFailed = true;
        return false;
    }
}

/** A STOP while Aether connects: what plays in the engine has to go too. */
async function untilConnectionIsMade(): Promise<void> {
    if (!reconnectInFlight) return;
    let isOver = false;
    reconnectInFlight.catch(() => {}).finally(() => { isOver = true; });
    const until = Date.now() + TAKE_WAITS_FOR_HANDSHAKE_MS;
    while (!isCasparConnected.value && !isOver && Date.now() < until) await wait(20);
}

/** The source of the Live button took the place of a live row, and nothing of the rundown plays under it. */
async function bringLiveRowBack(): Promise<boolean> {
    if (!isForkMode() || !isOnAirLiveSource()) return false;
    returningLiveSince = playStartTime.value;
    const token = ++playToken;
    // If it cannot play, the row after it takes the source off: Return is an order.
    await whileTaking(token, () => playItemAt(queuedItems.findIndex((it) => queueKey(it) === currentKey), token, false, true));
    return true;
}

/** Orders of the operator that decide what is on layer 20. The last one counts. */
let liveOrders = 0;

/** Longer than a handshake that finds an engine in order. */
const TAKE_WAITS_FOR_HANDSHAKE_MS = 2_000;
/**
 * A take waits for a connection that is being made, to its end: the handshake asks what is on
 * air and draws graphics, and would do so over the take. One that hangs on something does not
 * hold a take that can go out.
 */
async function connectForTake(hold: TakeHold): Promise<void> {
    if (isCasparConnected.value && (!reconnectInFlight || engineMode.value === 'stock')) return;
    hold.isConnecting = true;
    try {
        const isUp = isCasparConnected.value;
        const connecting = casparPlayoutService.connect!();
        if (!isUp) await connecting;
        else await Promise.race([connecting.catch(() => {}), wait(TAKE_WAITS_FOR_HANDSHAKE_MS)]);
    } catch (error) {
        hold.isConnecting = false;
        // The engine is away for longer. The row of the take goes out, from its start, when it is back.
        if (hold.token === playToken) {
            updateDisplayedTime(0);
            currentCasparDurationMs.value = 0;
            enterEngineOutage('no connection for the take');
        }
        throw error;
    } finally {
        hold.isConnecting = false;
    }
}

export const casparPlayoutService: PlayoutService = {
    engine: 'casparcg',
    label: 'CASPAR',
    supports: {
        preview: false,
        streaming: false,
        hardwareOutput: true,
        compliance: true,
        cue: true
    },

    async connect() {
        reconnectRequested = true;
        await runReconnectAttempt(true);
    },

    engineEnds() {
        enginesEnded += 1;
        isCasparConnected.value = false;
    },

    async disconnect() {
        reconnectRequested = false;
        clearReconnectTimer();
        stopHeartbeat();
        reconnectAttempt = 0;
        await this.stop({ lowerGraphics: true });
        // It can take long if the engine hangs. A connection that was asked for meanwhile stays.
        if (reconnectRequested) return;
        isCasparConnected.value = false;
        await disposeFeedbackListener();
    },

    async play(items, startIndex, resumeSeekMs = 0) {
        // Synchronously take control BEFORE any await: bump the play token at
        // the top so an in-flight take()/advance cannot clobber this play
        // request, and open the advance dedup window for a fresh run
        // (plan §1.4).
        const token = ++playToken;
        liveOrders += 1;
        invalidatePreloads();
        activeGuard.clear();
        lastAdvanceUuid = null;
        lastAdvanceAt = 0;
        wasPlayingOnDisconnect = false;
        cancelEngineRecovery();
        if (resumeEvalTimer) clearTimeout(resumeEvalTimer);
        resumeEvalTimer = null;

        // Crash-resume seek offset, consumed by playItemAt's dispatch.
        pendingResumeSeekMs = resumeSeekMs > 0 ? Math.round(resumeSeekMs) : 0;

        // Claim the new current item SYNCHRONOUSLY, before any await. The
        // stale-advance guard in the `caspar://advance` listener drops events
        // whose uuid does not match `currentKey`; if we left the OLD key in
        // place across the connect()/ensureFeedbackListener() awaits (and the
        // duration-resolution window inside playItemAt), the previous clip's
        // EOF advance could fire during the dispatch, advance from the OLD
        // item's position and clobber this manual play with the old item's
        // successor ("plays a file above the running one → skips to next").
        claimCurrentKey(startIndex >= 0 && startIndex < items.length
            ? queueKey(items[startIndex]!)
            : null);
        // Its Skip and Retry are about the take before this one.
        manualTakeFailure.value = null;
        fenceForkNaturalCuts();

        await whileTaking(token, async (hold) => {
            await ensureFeedbackListener();
            await connectForTake(hold);
            // A newer take or a STOP while it connected.
            if (token !== playToken) return;

            queuedItems = items.map((i: any) => ({ ...i }));
            playStartTime.value = Date.now();
            playStartIndex.value = startIndex;

            if (startIndex < 0 || startIndex >= queuedItems.length) {
                await this.stop();
                return;
            }

            await playItemAt(startIndex, token, true);
        });
    },

    async pause() {
        if (!isCasparConnected.value) return;
        await sendRawCommand(`PAUSE ${PROGRAM_CHANNEL}-${CASPAR_LAYERS.video}`);
        isCasparPlaying.value = false;
        // Tell Rust to suppress the watchdog/EOF advance while paused.
        await invoke('caspar_set_playback_paused', { paused: true }).catch(() => {});
        pushCheckpoint('pause');
        const snapshot = loadPlaybackState();
        if (snapshot) {
            savePlaybackState(snapshot.uuid, Date.now() - currentCasparMs.value, snapshot.durationMs, {
                itemId: snapshot.itemId,
                playlistId: snapshot.playlistId,
                path: snapshot.path,
                trimInMs: snapshot.trimInMs,
                trimOutMs: snapshot.trimOutMs,
                positionMs: currentCasparMs.value,
                updatedAt: Date.now(),
                paused: true,
                channelOutputRateHz: snapshot.channelOutputRateHz,
            });
        }
    },

    async stop({ lowerGraphics = false } = {}) {
        const token = ++playToken;
        liveOrders += 1;
        const clears = expectStopClears();
        const stopped = lastClip;
        const engine = enginesEnded;
        isOffAir = true;
        fenceForkNaturalCuts();
        forkPendingTakeTag = null;
        forkStartingTag = null;
        invalidatePreloads();
        activeGuard.clear();
        playbackCoordinator.stop('operator stop');
        isCasparPlaying.value = false;
        liveLayer.releaseButton();
        currentCasparDurationMs.value = 0;
        claimCurrentKey(null);
        updateDisplayedTime(0);
        timelineTimers.forEach(clearTimeout);
        timelineTimers = [];
        pendingResumeSeekMs = 0;
        wasPlayingOnDisconnect = false;
        cancelEngineRecovery();
        if (resumeEvalTimer) clearTimeout(resumeEvalTimer);
        resumeEvalTimer = null;
        try {
            if (!isCasparConnected.value) await untilConnectionIsMade();
            if (isCasparConnected.value) {
                // The queue first: a row that the engine cuts to meanwhile brings its own graphics.
                if (isForkMode()) {
                    await invoke('caspar_fork_queue_clear', {
                        channel: PROGRAM_CHANNEL,
                        layer: CASPAR_LAYERS.video,
                        after: null,
                        expect: null,
                    }).catch((error) => console.warn('[CasparCG] QUEUE CLEAR on stop failed', error));
                }
                if (engine === enginesEnded) await takeBadgeOff();
            }
            if (lowerGraphics) lowerBarGraphics();
            await this.clearOverlays?.();
        } catch (error) {
            // The video goes off all the same.
            await clears.send().catch(() => {});
            throw error;
        }
        try {
            await clears.send();
            if (lastClip === stopped) lastClip = null;
            // A take that started meanwhile owns everything below, the graphics too.
            if (token !== playToken) return;
            resetForkState();
            fallbackHealth.onAir = null;
            fallbackHealth.rundownFinished = false;

            // Release Rust playback ownership.
            await invoke('caspar_clear_playback').catch(() => {});
            await invoke('caspar_set_playback_paused', { paused: false }).catch(() => {});

            const store = useRundownStore();
            store.stopPlaybackProgressTimer();
            pushCheckpoint('stop');
        } finally {
            if (token === playToken && isCasparConnected.value) await finishStopGraphics();
        }
    },

    async cue(item) {
        assertIngestorReady(item);

        await ensureFeedbackListener();
        if (!isCasparConnected.value) {
            await this.connect();
        }

        if (item.type === 'live') {
            const liveCommand = buildLiveCommand(item.path);
            if (!liveCommand) {
                throw new Error('No CasparCG live source configured. Set a Live Input Source in Settings.');
            }
            await sendRawCommand(liveCommand);
            return;
        }

        // Layer 10 has only one background producer. Replacing it with an
        // arbitrary CUE while a clip is on-air silently disarms the scheduled
        // LOADBG ... AUTO and can put the wrong item to air at EOF. On-air cue
        // is therefore allowed only for the actual UUID successor, which is
        // re-armed as AUTO; cueing any other item belongs to an off-air/preview
        // workflow and is rejected rather than compromising programme output.
        if (isCasparPlaying.value && currentKey) {
            const currentIndex = queuedItems.findIndex((queued) => queueKey(queued) === currentKey);
            const scheduledNext = currentIndex >= 0 ? queuedItems[currentIndex + 1] : null;
            if (!scheduledNext || queueKey(scheduledNext) !== queueKey(item)) {
                throw new Error('Cannot cue a non-next item while programme is on air: it would replace the protected AUTO background.');
            }

            if (isForkMode()) {
                scheduleForkSync();
                return;
            }

            // Same rule as preloadNextItemAt: until the on-air clip has
            // proved it is rendering, the background may still hold the clip
            // that is about to reach air, and replacing it would skip it.
            const onAirKey = currentKey;
            const onAirStarted = isOnAirLiveSource()
                || await waitForOnAirFirstFrame(onAirKey, PRELOAD_ARM_CONFIRMATION_TIMEOUT_MS);
            if (currentKey !== onAirKey) {
                throw new Error('Cannot cue: the on-air item changed while the cue was waiting. Cue again.');
            }
            if (!onAirStarted) {
                throw new Error('Cannot cue yet: the on-air clip has not confirmed it is playing. Try again in a moment.');
            }

            invalidatePreloads();
            const token = playToken;
            const epoch = preloadGeneration;
            const hydrated = hydratePlayoutItem(item);
            const result = await dispatchLoadbg(
                hydrated,
                PROGRAM_CHANNEL,
                CASPAR_LAYERS.video,
                true,
                () => token !== playToken || epoch !== preloadGeneration
            );
            if (result !== null && token === playToken && epoch === preloadGeneration) {
                preloadedKeys.add(queueKey(item));
                preloadedFingerprints.set(queueKey(item), {
                    trimInMs: hydrated.trim_in_ms,
                    trimOutMs: hydrated.trim_out_ms,
                    path: hydrated.path
                });
            }
            return;
        }

        const hydrated = hydratePlayoutItem(item);
        await dispatchLoadbg(hydrated, PROGRAM_CHANNEL, CASPAR_LAYERS.video, false);
        updateDisplayedTime(0);
    },

    async take() {
        lastAdvanceUuid = null;
        lastAdvanceAt = 0;
        playStartTime.value = Date.now();
        pendingResumeSeekMs = 0;
        wasPlayingOnDisconnect = false;
        cancelEngineRecovery();
        if (resumeEvalTimer) clearTimeout(resumeEvalTimer);
        resumeEvalTimer = null;

        // Claim both the queue identity and the local cancellation generation
        // before the first await. Connecting can take seconds; an EOF event
        // from the previous item in that window must be unable to advance the
        // newly requested take's successor.
        const store = useRundownStore();
        const item = store.selectedItem;
        if (!item) return;

        const takeResult = playbackCoordinator.initiateTake(
            { targetItemId: item.id, rundownRevision: (store as any).rundownRevision || 0, source: 'manual' },
            store.getPlayableItems() as any
        );

        if (!takeResult) {
            const errorMsg = `Cannot take item "${item.filename}": PlaybackCoordinator rejected take intent.`;
            manualTakeFailure.value = { itemId: item.id, filename: item.filename, message: errorMsg };
            throw new Error(errorMsg);
        }

        claimCurrentKey(queueKey(item));
        fenceForkNaturalCuts();
        manualTakeFailure.value = null;
        playToken += 1;
        liveOrders += 1;
        const takeToken = playToken;
        invalidatePreloads();
        activeGuard.clear();

        await whileTaking(takeToken, async (hold) => {
            await connectForTake(hold);
            if (takeToken !== playToken) return;

            await playItemWithIntent(item as any, takeResult.intent, takeToken);
        });
    },

    async clear() {
        await this.stop();
    },

    async cutToLive() {
        if (!isCasparConnected.value) {
            await this.connect();
        }
        const liveCommand = buildLiveCommand();
        if (!liveCommand) {
            throw new Error('No CasparCG live source configured. Set a DeckLink Input Device or Live Route in Settings.');
        }
        const order = liveOnItsWay = ++liveOrders;
        // That search would take the source off again. A clip that it found already stays, under the source.
        if (searchToken === playToken && !forkPendingTakeTag) playToken += 1;
        // A clip on its way may clear layer 20 on its first frame.
        if (isForkMode()) await untilTakeIsOnAir(() => order !== liveOrders, isTakeOnItsWay);
        try {
            await letStopClearFirst();
            if (order !== liveOrders) return;
            const drawRating = await ratingUnderLive();
            if (order !== liveOrders) return;
            await liveLayer.clear();
            // A take, a STOP or the way back came after it.
            if (order !== liveOrders) return;
            // Until the source opens, and if it never does.
            await drawRating(() => order === liveOrders);
            if (order !== liveOrders) return;
            await liveLayer.play(liveCommand, { by: 'button' });
        } catch (error) {
            if (liveOnItsWay === order) liveOnItsWay = 0;
            // Refused, and the row that it took off can come back.
            if (order === liveOrders && isCasparConnected.value && !liveLayer.last() && !await bringLiveRowBack()
                && isOffAir && fallbackHealth.rundownFinished) drawFallbackGraphics();
            throw error;
        }
        if (order !== liveOrders) return;
        liveOnItsWay = 0;
        isCasparPlaying.value = true;
        updateDisplayedTime(0);
    },

    async returnFromLive() {
        const order = ++liveOrders;
        const before = liveLayer.lastAsked();
        if (!isCasparConnected.value) liveLayer.releaseButton();
        else if (!isLiveActive.value || !await bringLiveRowBack()) {
            await (await ratingUnderLive())(() => order === liveOrders);
            // Also when a take came meanwhile and failed: only a newer source stays.
            await liveLayer.clear(before);
            // A take over it failed, and nothing of the rundown was left under it.
            if (order === liveOrders && waitsForWayBack?.token === playToken) await followEngine(waitsForWayBack.ended, waitsForWayBack.before ?? (lastClip?.ended && !queueContainsKey(queuedItems, tagBase(lastClip.tag)) ? lastClip.tag : ''));
            // The rundown ended under the button: nothing else takes the badge of its last row off.
            else if (order === liveOrders && isOffAir && fallbackHealth.rundownFinished) drawFallbackGraphics();
            else await goOnFromClipUnderLive(() => order === liveOrders);
        }
    },

    async refreshQueue(items) {
        // Identity-keyed: the current item is tracked by `currentKey`, so a
        // reordered/replaced queue is re-resolved on the next advance without any
        // index remapping. This is the §A desync fix.
        if (!isCasparPlaying.value || !currentKey) {
            queuedItems = items.map((i: any) => ({ ...i }));
            invalidatePreloads();
            return;
        }

        // Ownership guard (audit T0-3): while a clip is on air, only a queue
        // that still contains the on-air UUID may replace the live snapshot.
        // The store protects the on-air row from deletion, so an incoming
        // list without `currentKey` can only be a *different* playlist (an
        // offline tab being edited or loaded). Adopting it would make the
        // next EOF advance resolve `currentIndex === -1` and STOP + CLEAR the
        // program layer -- dead air. Keep the current queue untouched.
        if (!queueContainsKey(items, currentKey)) {
            console.warn(
                '[CasparCG] refreshQueue ignored: incoming queue does not contain the on-air item',
                { currentKey, incomingCount: items.length }
            );
            return;
        }

        queuedItems = items.map((i: any) => ({ ...i }));

        // Fork mode: diff against `QUEUE INFO`, then `QUEUE CLEAR AFTER …
        // EXPECT <on-air>` and queue the tail. A stale edit gets `409` and is
        // re-planned; the on-air item and its unchanged successors stay.
        if (isForkMode()) {
            scheduleForkSync();
            return;
        }

        // A queued AUTO background belongs to the prior queue topology. Keep
        // the foreground token intact (the on-air clip must continue), but
        // replace an obsolete background with the new UUID-successor. Without
        // this an operator who moves or deletes the next row can see CasparCG
        // auto-take the old background while the frontend advances to the
        // edited queue.
        const currentIndex = queuedItems.findIndex((item) => queueKey(item) === currentKey);
        if (currentIndex < 0) {
            invalidatePreloads();
            return;
        }

        const nextItem = queuedItems[currentIndex + 1];
        if (!nextItem || nextItem.type !== 'video') {
            invalidatePreloads();
            return;
        }
        const nextKey = queueKey(nextItem);
        const liveNextItem = findLiveItemById(nextKey) ?? nextItem;

        // A queue update unrelated to the immediate successor must not throw
        // away a valid, already-armed AUTO background. Doing so close to EOF
        // would force a fallback PLAY and restart the correctly transitioned
        // item from frame zero.
        if (preloadedKeys.has(nextKey) && preloadMatchesItem(nextKey, liveNextItem)) return;

        invalidatePreloads();
        const token = playToken;
        const epoch = preloadGeneration;
        void preloadNextItemAt(currentIndex + 1, token, 6, 250, epoch).catch((error) => {
            console.warn('[CasparCG] Failed to re-arm AUTO preload after rundown edit', error);
        });
    },

    onAdvance(callback) {
        onAdvanceCallback = callback;
    },

    async getOutputs() {
        return [];
    },

    async getInputs() {
        return [];
    },

    /// Removed no-op stub. When live-input scene routing is needed, implement
    /// AMCP routing for the live input layer (20) here.

    /// Station logo (layer 30) — always-on persistent branding.
    /// Reads strictly from the CG configuration path for Layer 30 (settings.cg).

    handleProcessStateEvent(status: CasparProcessStatus) {
        if (status.state === 'crashed' || status.state === 'starting' || status.state === 'stopped') {
            // Whatever answers next is (or may be) a new engine with empty layers.
            engineRestartSuspected = true;
            if (status.state !== 'starting' || status.exitCode != null) engineExitObserved = true;
            if (isCasparPlaying.value && currentKey != null) {
                wasPlayingOnDisconnect = true;
                // The outage is declared from the OSC clock, not from this
                // event alone: a status poll can read `starting` from one
                // slow port probe while the engine is playing normally.
                scheduleOutageProbe(`supervisor reported CasparCG ${status.state}${status.exitCode != null ? `, exit code ${status.exitCode}` : ''}`);
            }
            if (status.state === 'stopped') {
                isCasparConnected.value = false;
                clearReconnectTimer();
                stopHeartbeat();
            } else {
                markDisconnected(`Process supervisor reported CasparCG ${status.state}`);
            }
            if (status.state === 'crashed' && engineRecovery.value.phase === 'outage') {
                const why = status.circuitBreakerTripped
                    ? 'crash loop: automatic relaunch paused. Use Relaunch & Reset'
                    : (status.lastError || 'automatic relaunch unavailable. Use Relaunch');
                setEngineRecovery('outage', `CasparCG is down (${why}). "${engineRecovery.value.filename || 'The interrupted clip'}" resumes when the engine is back`);
            }
        } else if (status.state === 'operational' || status.state === 'external_running') {
            if (!isCasparConnected.value || !reconnectRequested) {
                console.info(`[CasparCG] Process supervisor reported CasparCG is ${status.state}. Connecting...`);
                reconnectRequested = true;
                runReconnectAttempt(true).catch((err) => {
                    console.warn('[CasparCG] Reconnect after process state change failed:', err);
                });
            }
        }
    },

    async seekMedia(_inputName: string, timeCursor: number) {
        updateDisplayedTime(timeCursor);
    },

    /// Draws the graphics of `item`: badge, texts, logo and show tag. The button
    /// that shows the advisory again calls this too, so the texts start over.
    async applyComplianceForItem(item, row) {
        // A live row that opens: not over the clip under it, and not undone by what waits for its first frame.
        const tag = row ? null : liveSound.opening();
        if (!row && liveRowToCome()?.id === item.id) liveRowEarly = { item, token: playToken };
        if (tag && item.id === liveLayer.last()?.item?.id) await drawLiveRow(item, tag);
        else await drawGraphics(item, row);
    },

    /// Clears per-item compliance layers: 31 (rating), 32 (explanation), 34 (TP).
    /// The logo on layer 30 stays, with its tag, and the page of 32 comes back empty.
    async clearCompliance() {
        if (!isCasparConnected.value) return;
        const openingTag = liveSound.opening();
        const opening = openingTag ? liveLayer.last()?.item : undefined;
        const toCome = opening ? null : liveRowToCome();
        const item = opening ?? itemForGraphics();
        const empty = { ...item, complianceRating: 'none' as const, complianceText: '__LOGO_ONLY__', complianceDescriptors: [] };
        if (toCome) liveRowEarly = { item: { ...toCome, complianceRating: 'none', complianceText: '__LOGO_ONLY__', complianceDescriptors: [] }, token: playToken };
        const ask: typeof liveRowAsk = opening ? liveRowAsk = { item: empty, tag: openingTag } : null;
        const logoStays = graphicsMode === 'split' && graphicsWanted;
        if (!logoStays) graphicsWanted = false;
        await clearBadge();
        // The engine may have cut meanwhile: then that row, with its badge.
        if (logoStays) {
            await drawGraphics(lastAppliedComplianceItem ?? empty);
            // What waits for the first frame of a live row would bring it back.
            const tag = liveSound.opening();
            if (tag && ask && liveRowAsk === ask && item.id === liveLayer.last()?.item?.id && lastAppliedComplianceItem === empty) await drawLiveRow(empty, tag);
        } else if (ask && liveRowAsk === ask && !lastAppliedComplianceItem) {
            // Its page is gone. One that is loaded before the source opens is empty too.
            lastAppliedComplianceItem = empty;
            ask.isDrawn = true;
        }
        pushCheckpoint('');
    },

    /// Forces a refresh of the graphics pages (e.g. after template deployment)
    async reloadComplianceTemplate() {
        if (!isCasparConnected.value) return;
        advisorySvgCache.invalidate();
        graphicsOrders += 1;
        // A row is on air with one page for everything, and so are the lines of the
        // rows that wait: it stays so until the next STOP.
        const staysCombined = graphicsMode === 'combined' && badgePage.loaded && isCasparPlaying.value;
        for (const page of [badgePage, logoPage]) {
            const isThere = page === badgePage || page.loaded || isPageScheduled(page);
            forgetPage(page);
            if (isThere) await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: page.layer }).catch(() => {});
        }
        isModeHeld = staysCombined;
        await new Promise(r => setTimeout(r, 100));
        try {
            await casparPlayoutService.applyComplianceForItem?.(itemForGraphics());
        } finally {
            isModeHeld = false;
        }
        forkGraphicsChanged();
    },

    /// STOP: clears the on-demand crawl layer (33). The graphics of the bar are not of a row: see `stop`.
    async clearOverlays() {
        // Also while the engine is away: a reconnect puts an active crawl back.
        if (getSettingsSnapshot().cgCrawlActive) useSettingsStore().updateSettings({ cgCrawlActive: false });
        cancelCrawlClear();
        if (!isCasparConnected.value) return;
        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.crawl }).catch(() => {});
    },

    /// Clears the station logo layer (30). (plan §B / §3.2)
    async clearBranding() {
        if (!isCasparConnected.value) return;
        graphicsOrders += 1;
        forgetPage(logoPage);
        if (graphicsMode === 'split') graphicsWanted = false;
        await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: CASPAR_LAYERS.stationLogo }).catch(() => {});
    },

    async startDeckLink(outputName: string) {
        if (!isCasparConnected.value) await this.connect();
        const deviceMatch = outputName.match(/\d+/);
        const deviceId = deviceMatch ? deviceMatch[0] : '1';
        const settings = getSettingsSnapshot();
        const cmdParts = [`ADD ${PROGRAM_CHANNEL} DECKLINK ${deviceId}`];
        if (settings.decklinkEmbeddedAudio) cmdParts.push('EMBEDDED_AUDIO');
        if (settings.decklinkLatency && settings.decklinkLatency !== 'normal') cmdParts.push(`LATENCY_${settings.decklinkLatency.toUpperCase()}`);
        if (settings.decklinkKeyer && settings.decklinkKeyer !== 'external') cmdParts.push(`KEYER_${settings.decklinkKeyer.toUpperCase()}`);
        if (settings.decklinkBufferDepth && settings.decklinkBufferDepth !== 3) cmdParts.push(`BUFFER_DEPTH ${settings.decklinkBufferDepth}`);
        if (settings.decklinkKeyDevice && settings.decklinkKeyDevice > 0) cmdParts.push(`KEY_DEVICE ${settings.decklinkKeyDevice}`);
        // Audit T2-16: REMOVE answers 404 when no DeckLink consumer is
        // attached yet (the normal first-start case). That must not abort
        // the ADD that follows.
        try {
            await sendRawCommand(`REMOVE ${PROGRAM_CHANNEL} DECKLINK ${deviceId}`);
        } catch (error) {
            console.info(`[CasparCG] DeckLink ${deviceId} REMOVE before ADD reported: ${String(error)}`);
        }
        await sendRawCommand(cmdParts.join(' '));
    },

    async stopDeckLink(outputName: string) {
        if (!isCasparConnected.value) await this.connect();
        const deviceMatch = outputName.match(/\d+/);
        const deviceId = deviceMatch ? deviceMatch[0] : '1';
        await sendRawCommand(`REMOVE ${PROGRAM_CHANNEL} DECKLINK ${deviceId}`);
        try {
            const info = await sendRawCommand(`INFO ${PROGRAM_CHANNEL}`);
            if (info.toLowerCase().includes(`decklink ${deviceId}`)) {
                console.warn(`[CasparCG] DeckLink ${deviceId} may still be active after REMOVE`);
            }
        } catch {}
    }
};

/// The crawl was switched off and is leaving; its layer is cleared after that.
let crawlClearTimer: ReturnType<typeof setTimeout> | null = null;

/// The layer has another crawl now, or none: the clear of the old one would hit that.
function cancelCrawlClear() {
    if (crawlClearTimer) clearTimeout(crawlClearTimer);
    crawlClearTimer = null;
}

/// What the page on layer 33 has had from us, see `crawlPayload`.
let crawlTold: CrawlPayload | null = null;

/// Toggle the on-demand crawl (layer 33, CG template). Uses the typed CG commands
/// so the payload is serde-serialized (fixes the broken hand-rolled `escapeJson`
/// that corrupted crawls with quotes/newlines/emoji — plan §B). No MIXER on the
/// crawl layer — templates self-position.
export const toggleCrawlTicker = async () => {
    if (!isCasparConnected.value) return;
    cancelCrawlClear();
    const settings = getSettingsSnapshot();
    const crawlLayer = CASPAR_LAYERS.crawl;

    // The state changes before the engine answers: a STOP or another click meanwhile has to see it.
    if (settings.cgCrawlActive) {
        settings.updateSettings({ cgCrawlActive: false });
        pushCheckpoint('crawl-off');
        await invoke('caspar_cg_stop', { channel: PROGRAM_CHANNEL, layer: crawlLayer }).catch(() => {});
        if (settings.cgCrawlActive) return;
        cancelCrawlClear();
        crawlClearTimer = setTimeout(async () => {
            crawlClearTimer = null;
            await invoke('caspar_clear_layer', { channel: PROGRAM_CHANNEL, layer: crawlLayer }).catch(() => {});
        }, 1000);
    } else {
        settings.updateSettings({ cgCrawlActive: true });
        pushCheckpoint('crawl-on');
        crawlTold = crawlPayload(settings);
        await invoke('caspar_cg_add', {
            channel: PROGRAM_CHANNEL,
            layer: crawlLayer,
            template: settings.cgCrawlTemplate || 'playout/crawl',
            play: true,
            data: crawlTold
        }).catch((e: any) => {
            console.warn('[CasparCG] Failed to add crawl CG', e);
        });
    }
};

export const updateCrawlTickerText = async () => {
    if (!isCasparConnected.value) return;
    const settings = getSettingsSnapshot();
    const crawlLayer = CASPAR_LAYERS.crawl;
    if (settings.cgCrawlActive) {
        crawlTold = crawlPayload(settings, crawlTold);
        await invoke('caspar_cg_update', {
            channel: PROGRAM_CHANNEL,
            layer: crawlLayer,
            data: crawlTold
        }).catch((e: any) => {
            console.warn('[CasparCG] Failed to update crawl CG', e);
        });
    }
};

// Automatically bind process supervisor lifecycle to playout engine
onCasparProcessStateChange((status) => {
    casparPlayoutService.handleProcessStateEvent?.(status);
});

// Fork mode: a queued clip holds an open decoder, so Windows refuses to
// delete its file. Remove the asset's waiting rows before the library
// trashes or purges it, and keep them out of the queue for a while.
registerAssetReleaseHandler((assetUuids) => {
    if (!isForkMode()) return null;
    const assets = new Set(assetUuids);
    const holdUntil = Date.now() + FORK_RELEASED_ASSET_HOLD_MS;
    for (const asset of assets) forkReleasedAssets.set(asset, holdUntil);
    const tags = forkWaitingTags.filter((tag) => {
        const rowId = forkClips.get(tag)?.rowId ?? tagBase(tag);
        const row = findLiveItemById(rowId) ?? queuedItems.find((it) => queueKey(it) === rowId);
        return !!row && assets.has((row as any).playoutvueId);
    });
    if (tags.length === 0) return null;
    return (async () => {
        for (const tag of tags) {
            const reply = await invoke<ForkReply>('caspar_fork_queue_remove', {
                channel: PROGRAM_CHANNEL,
                layer: CASPAR_LAYERS.video,
                tag,
                expect: null,
            });
            if (reply.code < 400) forkWaitingTags = forkWaitingTags.filter((t) => t !== tag);
        }
        scheduleForkSync();
    })();
});

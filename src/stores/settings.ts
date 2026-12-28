import { defineStore } from 'pinia';
import type { PlayoutEngine } from '../services/playout';
import type { GraphicsBarView } from '../composables/graphicsBarControl';
import { DEFAULT_THEME_ID, THEME_IDS, type ThemeId } from '../config/themes';
import { keepStartingAfterUpgrade } from '../lib/engineStartup';

export interface CgAdvisoryTemplateConfig {
    themeName?: string;
    customLogoSvgPath?: string;
    /** `assets/<sha256>.<png|webp>`: a picture of the graphics bank as station logo. */
    customLogoImage?: string;
    customRatingSvgPaths?: Record<string, string>;
    badgeShape?: string;
    ratingShape?: string;
    logoShape?: string;
    logoBase?: string;
    logoGrad?: string;
    logoSize?: number;
    logoRadius?: number;
    logoExtrusion?: string;
    logoSpecular?: string;
    logoShadow?: string;
    logoFont?: string;
    stencilStyle?: 'neumorphic' | 'frosted' | 'contrast' | string;
    fontFamily: string;
    topOffsetPx: number;
    rightOffsetPx: number;
    textOffsetYPx?: number;
    anchorPosition?: string;
    badgeSizePx: number;
    badgeFontSizePx: number;
    badgeBorderRadiusPx: number;
    shadowBlurPx?: number;
    explanationFontSizePx: number;
    warningLeadFontSizePx: number;
    warningBodyFontSizePx: number;
    warningIconSizePx: number;
    accentLineHeightPx: number;
    accentStyle?: 'gradient' | 'solid' | 'bevel' | 'none' | string;
    accentColor: string;
    ratingHoldSec: number;
    warningHoldSec: number;
    [key: string]: any;
}

export const DEFAULT_CG_ADVISORY_CONFIG: CgAdvisoryTemplateConfig = {
    themeName: 'frosted',
    badgeShape: 'squircle',
    logoShape: 'squircle',
    stencilStyle: 'neumorphic',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    topOffsetPx: 60,
    rightOffsetPx: 60,
    textOffsetYPx: 0,
    anchorPosition: 'top-right',
    badgeSizePx: 54,
    badgeFontSizePx: 27,
    badgeBorderRadiusPx: 12,
    shadowBlurPx: 18,
    explanationFontSizePx: 13,
    warningLeadFontSizePx: 10.5,
    warningBodyFontSizePx: 12,
    warningIconSizePx: 28,
    accentLineHeightPx: 2,
    accentStyle: 'gradient',
    accentColor: 'rgba(255, 255, 255, 0.95)',
    ratingHoldSec: 30,
    warningHoldSec: 30,
    customLogoSvgPath: '',
    customRatingSvgPaths: {},
};

/**
 * Audit T2-23: persisted settings were restored verbatim. A hand-edited or
 * corrupted localStorage entry (or an older schema) could put a non-enum
 * value into an AMCP command (`LATENCY_UNDEFINED`), a NaN into a layer
 * position, or a string into a port. Coerce every enumerated / numeric field
 * back to a valid value; unknown keys are left alone.
 */
const ENUM_FIELDS: Record<string, readonly string[]> = {
    playoutEngine: ['casparcg', 'obs'],
    theme: THEME_IDS as readonly string[],
    uiScale: ['standard', 'comfortable', 'large'],
    recycleBinAutoPurge: ['disabled', '1week', '2weeks', '3weeks', '1month'],
    qcSensitivity: ['strict', 'production', 'lenient'],
    decklinkLatency: ['normal', 'low', 'default'],
    decklinkKeyer: ['external', 'external_separate_device', 'internal', 'default'],
    playoutProfile: ['PAL_1080I50', 'PAL_1080P25'],
    locale: ['el', 'en'],
    graphicsBarView: ['closed', 'names', 'pictures'],
    graphicsBarOpensWith: ['names', 'pictures'],
    airRequestView: ['auto', 'line', 'card'],
};

const INT_FIELDS: Record<string, { min: number; max: number }> = {
    decklinkOutputDevice: { min: 0, max: 32 },
    decklinkInputDevice: { min: 0, max: 32 },
    decklinkKeyDevice: { min: 0, max: 32 },
    decklinkBufferDepth: { min: 1, max: 16 },
    casparOscPort: { min: 1, max: 65535 },
    transitionFrames: { min: 0, max: 100 },
    prerollFrames: { min: 0, max: 100 },
    lastAutoPurgeCheck: { min: 0, max: Number.MAX_SAFE_INTEGER },
    trimmerAudioVolume: { min: 0, max: 100 },
    relaunchResumeWithinS: { min: 0, max: 3600 },
    relaunchJoinWithinMin: { min: 0, max: 24 * 60 },
    relaunchCountdownS: { min: 0, max: 120 },
    forkQueueDepth: { min: 1, max: 8 },
    forkStallTicks: { min: 0, max: 1500 },
    mediaRootVerifiedAt: { min: 0, max: Number.MAX_SAFE_INTEGER },
    lookAheadRows: { min: 1, max: 50 },
    lookAheadMinutes: { min: 1, max: 720 },
    cgCrawlSpeed: { min: 0, max: 1000 },
};

/** A media-relative engine clip name. */
const FORK_CLIP_RELATIVE = /^[A-Za-z0-9_./ -]{0,256}$/;
/** An absolute local path (`D:/…` or `D:\…`): no quote, no control character. */
const FORK_CLIP_ABSOLUTE = /^[A-Za-z]:[\\/][^"\u0000-\u001f]{0,253}$/;

/** A single token of the AMCP grammar: letters, digits, `_`, `-`, `.` */
const AMCP_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

/** A key as Aether 3.x stored it: printable ASCII without whitespace, or empty (unset). */
const INGESTOR_TOKEN = /^[\x21-\x7e]{0,256}$/;

/**
 * Themes removed in the UI/UX plan (§12.2): both were tinted copies of `light`
 * that advertised neumorphism no component implemented. Operators who had one
 * selected land on `light` rather than being reset to the `dark` default by the
 * enum coercion below.
 */
const REMOVED_THEME_ALIASES: Record<string, string> = {
    'soft-slate': 'light',
    periwinkle: 'light',
};

export function sanitizeSettingsState<T extends Record<string, any>>(state: T, defaults: Record<string, any>): T {
    const aliasedTheme = REMOVED_THEME_ALIASES[state.theme as string];
    if (aliasedTheme) (state as any).theme = aliasedTheme;

    for (const [key, allowed] of Object.entries(ENUM_FIELDS)) {
        if (!allowed.includes(state[key])) {
            (state as any)[key] = defaults[key];
        }
    }
    for (const [key, range] of Object.entries(INT_FIELDS)) {
        const value = Number(state[key]);
        if (!Number.isFinite(value) || value < range.min || value > range.max) {
            (state as any)[key] = defaults[key];
        } else {
            (state as any)[key] = Math.round(value);
        }
    }
    // Strings that end up inside an AMCP command line as bare tokens.
    if (typeof state.decklinkInputFormat !== 'string' || !AMCP_TOKEN.test(state.decklinkInputFormat)) {
        (state as any).decklinkInputFormat = defaults.decklinkInputFormat;
    }
    // Clip inside `FALLBACK 1-10 "<clip>"`; empty = none. Media-relative, or
    // (AE-2) an absolute path on a local disk; never a quote, a control
    // character or a `..`. UNC paths are refused here as well as in the picker.
    if (typeof state.forkFallbackClip !== 'string'
        || !(FORK_CLIP_RELATIVE.test(state.forkFallbackClip) || FORK_CLIP_ABSOLUTE.test(state.forkFallbackClip))
        || state.forkFallbackClip.includes('..')) {
        (state as any).forkFallbackClip = defaults.forkFallbackClip;
    }
    for (const key of ['cgCrawlTemplate', 'cgExplanationTemplate'] as const) {
        const value = state[key];
        if (typeof value !== 'string' || !/^[A-Za-z0-9_./ -]{1,256}$/.test(value) || value.includes('..')) {
            (state as any)[key] = defaults[key];
        }
    }
    // Free-text strings must never carry control characters (CRLF would
    // split an AMCP command); the backend rejects them, but fix the store too.
    for (const key of ['liveInputSourceName', 'cgCrawlText', 'cgCrawlBadge', 'decklinkOutputName'] as const) {
        if (typeof state[key] !== 'string') {
            (state as any)[key] = defaults[key];
        } else if (/[\u0000-\u001f\u007f]/.test(state[key])) {
            (state as any)[key] = state[key].replace(/[\u0000-\u001f\u007f]/g, ' ');
        }
    }
    // AE-1: the registry the verified media root belongs to (marker id).
    if (typeof state.mediaRootRegistryId !== 'string' || !/^[!-~]{0,128}$/.test(state.mediaRootRegistryId)) {
        (state as any).mediaRootRegistryId = '';
    }
    if (typeof state.ingestorApiBaseUrl !== 'string' || !/^https?:\/\/[^\s]+$/i.test(state.ingestorApiBaseUrl)) {
        (state as any).ingestorApiBaseUrl = defaults.ingestorApiBaseUrl;
    }
    // The keys of Aether 3.x. They stay in the state only until `services/secrets.ts` has moved
    // them out; both travel in an HTTP header, so anything but one word is dropped.
    for (const key of ['ingestorApiToken', 'aiApiKey']) {
        const value = typeof state[key] === 'string' ? (state[key] as string).trim() : '';
        if (value && INGESTOR_TOKEN.test(value)) (state as any)[key] = value;
        else delete (state as any)[key];
    }
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(state.aiEffort as string)) {
        (state as any).aiEffort = 'medium';
    }
    // AE-4: the filler folder goes inside `FALLBACK 1-10 LIST "<folder>"`.
    if (typeof state.forkFillerFolder !== 'string'
        || !(FORK_CLIP_RELATIVE.test(state.forkFillerFolder) || FORK_CLIP_ABSOLUTE.test(state.forkFillerFolder))
        || state.forkFillerFolder.includes('..')) {
        (state as any).forkFillerFolder = '';
    }
    for (const key of ['forkFillerShuffle', 'forkFillOnDry'] as const) {
        if (typeof state[key] !== 'boolean') (state as any)[key] = key in defaults ? defaults[key] : true;
    }
    for (const key of ['trimmerAudioMuted', 'trimmerScrubAudio', 'playoutAutoRestart', 'cgCrawlEmergency'] as const) {
        if (typeof state[key] !== 'boolean') (state as any)[key] = defaults[key];
    }
    const cap = Number((state as any).aiMonthlyCapUsd);
    (state as any).aiMonthlyCapUsd = Number.isFinite(cap) && cap >= 0 ? cap : 0;
    return state;
}

export const useSettingsStore = defineStore('settings', {
    state: () => ({
        playoutEngine: 'casparcg' as PlayoutEngine,

        // Ingestor API
        ingestorApiBaseUrl: 'http://127.0.0.1:4353',
        // CG Studio AI designer. Its key, like the transcoder's API token, is not
        // here: see services/secrets.ts.
        aiProvider: 'anthropic' as const,
        aiModel: 'claude-opus-5',
        aiEffort: 'medium' as 'low' | 'medium' | 'high' | 'xhigh' | 'max',
        /** Soft monthly ceiling in US dollars; 0 means no cap. */
        aiMonthlyCapUsd: 0,

        // Media Paths
        localMediaPath: '',
        // MEDIA-FALLBACK-HANDOFF AE-1 (C3): the transcoder registry whose marker
        // was found in `localMediaPath`, and when (ms; 0 = never verified).
        mediaRootRegistryId: '',
        mediaRootVerifiedAt: 0,
        ffmpegBinPath: '',
        debugMode: false,

        // Trimmer audio monitoring (local output only; never the programme bus).
        // Volume is a percentage of the preview element's level.
        trimmerAudioMuted: false,
        trimmerAudioVolume: 80,
        // Short bursts of sound while stepping frames with the preview paused.
        trimmerScrubAudio: true,

        // Visual Theme — the ids come from `config/themes.ts` (§5.2)
        theme: DEFAULT_THEME_ID as ThemeId,

        // UI Scale ('standard' | 'comfortable' | 'large')
        uiScale: 'comfortable' as 'standard' | 'comfortable' | 'large',

        // Language of the app, never of what goes on air.
        locale: 'el' as 'el' | 'en',

        // Graphics bar under the rundown, and what its button and Ctrl+G open it with.
        graphicsBarView: 'closed' as GraphicsBarView,
        graphicsBarOpensWith: 'pictures' as Exclude<GraphicsBarView, 'closed'>,

        /** How a graphic that a program suggests shows: a line, a card, or a card where there is room. */
        airRequestView: 'auto' as 'auto' | 'line' | 'card',

        // Recycle Bin & Auto-Purge Policy ('disabled' | '1week' | '2weeks' | '3weeks' | '1month')
        recycleBinAutoPurge: 'disabled' as 'disabled' | '1week' | '2weeks' | '3weeks' | '1month',
        lastAutoPurgeCheck: 0 as number,

        // Compliance & QC Sensitivity ('strict' = everything flagged, 'production' = subclip alignment ok, 'lenient' = only severe errors)
        qcSensitivity: 'production' as 'strict' | 'production' | 'lenient',

        // Hardware Output
        decklinkOutputName: '',
        decklinkOutputDevice: 0,     // Blackmagic DeckLink device number for SDI output (0 = unset)
        decklinkInputDevice: 0,      // Blackmagic DeckLink device number for SDI ingest / live rebroadcast
        decklinkInputFormat: '1080i5000', // e.g. 1080i5000, 1080p2500, auto
        liveInputSourceName: '',
        casparConfigPath: '',
        casparOscPort: 6250,
        casparcgExecutablePath: '',
        casparcgConfigFilename: 'casparcg.config',
        casparAutoStart: false,
        casparAutoStartIsTheOperators: false,   // see keepStartingAfterUpgrade
        casparKeepAliveOnExit: true,
        casparAutoRelaunchOnCrash: true,

        // DeckLink consumer settings
        decklinkEmbeddedAudio: false,
        decklinkBufferDepth: 3,
        decklinkLatency: 'normal' as 'normal' | 'low' | 'default',
        decklinkKeyer: 'external' as 'external' | 'external_separate_device' | 'internal' | 'default',
        decklinkKeyDevice: 0,

        // PAL / SOTA playout profile
        playoutProfile: 'PAL_1080I50' as 'PAL_1080I50' | 'PAL_1080P25',
        transitionFrames: 2,
        prerollFrames: 2,

        // Crash recovery: re-issue PLAY ... SEEK at the crash-time position
        // when CasparCG restarts while a clip was on air.
        autoResumeAfterRestart: true,

        // PlayOut's own crash recovery (src-tauri/src/recovery.rs,
        // lib/relaunchRecovery.ts). After a relaunch with the channel stopped:
        // off air less than `relaunchResumeWithinS` -> resume the interrupted
        // clip; less than `relaunchJoinWithinMin` -> join the schedule where it
        // would be now; longer -> hold for the operator. The plan auto-confirms
        // after `relaunchCountdownS` (0 = always wait for the operator).
        playoutAutoRestart: true,
        relaunchResumeWithinS: 30,
        relaunchJoinWithinMin: 30,
        relaunchCountdownS: 10,

        // PlayOut fork of CasparCG (CASPAR-FORK-INTEGRATION-HANDOFF.md), used
        // when the engine answers `QUEUE 1-10 INFO`. D3: rows queued behind the
        // on-air item (each holds an open decoder). D5: the clip the engine
        // shows when its queue runs dry or a clip fails (media-relative, empty =
        // none), and the stall limit in channel ticks (50 = 2 s at 1080i50;
        // 0 = off).
        forkQueueDepth: 2,
        forkFallbackClip: 'playout/emergency',
        forkStallTicks: 50,
        // AE-4 (C3): a local folder the engine rotates as fillers (`FALLBACK
        // LIST`; empty = the single clip only), in random order, and whether a
        // natural end of the rundown leaves the fallback / fillers on air (F1).
        forkFillerFolder: '',
        forkFillerShuffle: true,
        forkFillOnDry: true,

        // AE-3 (C3): the look-ahead pre-flight checks the next rows due within
        // this window every 30 s (file under the verified root, size and uuid
        // match the sidecar).
        lookAheadRows: 5,
        lookAheadMinutes: 30,

        // Character Generator (CG) settings.
        //
        // §12.4: the per-rating PNG paths, the five layout positions,
        // `complianceRenderMode`, `cgCrawlPosition`, `cg.stationIdPath` and
        // `logosPath` were deleted here. They belonged to the legacy PNG
        // overlay path, which `caspar.ts` no longer takes -- it clears layers
        // 31/34 and renders everything through the layer-32 HTML5 advisory
        // template, whose geometry, colours and SVGs come from
        // `cgAdvisoryConfig` (authored in CG Studio, applied on deploy by
        // `updateCgAdvisoryFromDeployedPreset`). `stationIdEnabled` stays
        // because `caspar.ts` still reads it to gate `clearBranding()`.
        cg: {
            stationIdEnabled: true,
        },

        // CG Templates & Crawl state
        cgCrawlTemplate: 'playout/crawl',
        cgCrawlText: '',
        cgCrawlActive: false,
        // Not set ('' and 0): the page shows LIVE and moves at 120 px/s.
        cgCrawlBadge: '',
        cgCrawlSpeed: 0,
        cgCrawlEmergency: false,
        cgExplanationTemplate: 'playout/advisory',

        // Universal CG Advisory Template Customizer Configuration
        cgAdvisoryConfig: {
            ...DEFAULT_CG_ADVISORY_CONFIG
        } as CgAdvisoryTemplateConfig,
    }),

    actions: {
        updateSettings(payload: Partial<typeof this.$state>) {
            Object.assign(this.$state, payload);
        },
        /**
         * Mirrors a preset deployed from CG Studio into `cgAdvisoryConfig`, so
         * the next `cgData` payload carries what the operator designed.
         *
         * This used to be a hand-written list of about thirty `if (preset.x)`
         * lines — the same shape, and the same bug, as the two lists inside the
         * template itself: a key the studio started saving was silently dropped
         * here, and the operator's work reached the preset file but never the
         * air. Everything is carried now, and only the values that genuinely
         * need interpreting are interpreted.
         */
        updateCgAdvisoryFromDeployedPreset(preset: Record<string, any>) {
            if (!preset || typeof preset !== 'object') return;

            // Bookkeeping that belongs to the preset, not to the on-air config.
            const NOT_CONFIG = new Set(['id', 'name', 'rating', 'warnings', 'tp', 'meta']);

            const updated: CgAdvisoryTemplateConfig = {
                ...(this.cgAdvisoryConfig || {} as CgAdvisoryTemplateConfig),
            };

            for (const [key, value] of Object.entries(preset)) {
                if (NOT_CONFIG.has(key) || value === undefined) continue;
                updated[key] = value;
            }
            // A preset without artwork of its own ends the previous one's.
            if (preset.assets === undefined) delete updated.assets;
            // Nor does a look from before the logo could be a picture keep the picture.
            if (preset.customLogoImage === undefined) delete updated.customLogoImage;

            // --- the few that need more than copying -----------------------

            // Both spellings of the theme; the template reads either.
            if (preset.theme || preset.themeName) {
                updated.themeName = preset.theme || preset.themeName;
            }

            // The alias pairs stay in step, whichever side the preset used.
            const rShape = preset.ratingShape || preset.badgeShape;
            if (rShape) {
                updated.badgeShape = rShape;
                updated.ratingShape = rShape;
            }
            if (preset.ratingSize !== undefined || preset.badgeSizePx !== undefined) {
                updated.badgeSizePx = Number(preset.badgeSizePx ?? preset.ratingSize);
                updated.ratingSize = updated.badgeSizePx;
            }
            if (preset.ratingFontSize !== undefined || preset.badgeFontSizePx !== undefined) {
                updated.badgeFontSizePx = Number(preset.badgeFontSizePx ?? preset.ratingFontSize);
                updated.ratingFontSize = updated.badgeFontSizePx;
            }
            if (preset.hold_time !== undefined || preset.ratingHoldSec !== undefined) {
                updated.ratingHoldSec = Number(preset.ratingHoldSec ?? preset.hold_time);
            }
            if (preset.warning_hold_time !== undefined || preset.warningHoldSec !== undefined) {
                updated.warningHoldSec = Number(preset.warningHoldSec ?? preset.warning_hold_time);
            }
            if (preset.accentColor || preset.accentMid) {
                updated.accentColor = preset.accentColor || preset.accentMid;
            }
            if (preset.anchorPosition || preset.anchor) {
                updated.anchorPosition = preset.anchorPosition || preset.anchor;
            }

            // A font key ('inter') has to become a stack before it reaches the
            // template, which sets it as a CSS value.
            const rawFont = preset.fontFamily || preset.ratingFont;
            if (rawFont) {
                const lower = String(rawFont).toLowerCase();
                updated.fontFamily = (lower === 'system' || lower === 'default')
                    ? '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
                    : rawFont;
                updated.ratingFont = updated.fontFamily;
            }

            // Numbers that arrive as strings from a hand-edited preset file.
            for (const key of Object.keys(updated)) {
                if (!/Px$|Sec$|^logo(Size|Radius)$/.test(key)) continue;
                const n = Number(updated[key]);
                if (Number.isFinite(n)) updated[key] = n;
            }

            this.cgAdvisoryConfig = updated;
        },
        /** The choice of the station logo (`graphics_set_logo`). The look stays as it is. */
        setStationLogo(logo: { customLogoSvgPath: string; customLogoImage: string }) {
            const { customLogoSvgPath, customLogoImage } = logo;
            this.cgAdvisoryConfig = { ...this.cgAdvisoryConfig, customLogoSvgPath, customLogoImage };
        }
    },

    persist: {
        afterHydrate: (ctx) => {
            // Defaults are the store's own initial state.
            const defaults = (ctx.store.$options?.state?.() ?? {}) as Record<string, any>;
            sanitizeSettingsState(ctx.store.$state as Record<string, any>, defaults);
            // A station that never changed a setting has only its rundown stored.
            const usedBefore = ['settings', 'rundown'].some((key) => localStorage.getItem(key) !== null);
            if (keepStartingAfterUpgrade(ctx.store.$state, usedBefore)) ctx.store.$persist();
        }
    }
});

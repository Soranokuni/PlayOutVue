import type { ComplianceRating } from '../stores/rundown';
import type { PlayoutItem } from '../services/playout';
import { parseDescriptorsFromText, getGreekRatingDefaultText } from './greekCompliance';

/** The settings the advisory payload reads (a subset of the settings store). */
export interface AdvisorySettings {
    cgExplanationTemplate?: string;
    cgAdvisoryConfig?: {
        ratingHoldSec?: number;
        warningHoldSec?: number;
        customLogoSvgPath?: string;
        customLogoImage?: string;
        customRatingSvgPaths?: Record<string, string>;
        [key: string]: unknown;
    } | null;
}

/** The custom artwork that the advisory settings name. */
export interface AdvisorySvgs {
    customLogoSvg: string | null;
    customLogos: Record<string, string>;
    /** `assets/<sha256>.<png|webp>` next to the pages. */
    customLogoImage?: string;
    /** The station has a logo that cannot be read now. */
    keepLogo?: true;
}

export const NO_ADVISORY_SVGS: AdvisorySvgs = { customLogoSvg: null, customLogos: {} };

/** The advisory template (layer 32), with the legacy placeholder name mapped to the default. */
export function advisoryTemplateName(settings: AdvisorySettings): string {
    const template = settings.cgExplanationTemplate || 'playout/advisory';
    return template === 'testdada' ? 'playout/advisory' : template;
}

/** Same text for the same design, whatever the order its keys were saved in. */
export function advisoryStyleKey(settings: AdvisorySettings, svgs: AdvisorySvgs): string {
    return JSON.stringify(
        [advisoryTemplateName(settings), settings.cgAdvisoryConfig ?? null, svgs],
        (_key, value) => (value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
            : value),
    );
}

/** The `CG ADD`/`CG UPDATE` data of the advisory template for one item. */
export function buildAdvisoryCgData(item: PlayoutItem, settings: AdvisorySettings, svgs: AdvisorySvgs) {
    const rating = (item.complianceRating || 'none') as ComplianceRating;
    const tpFlag = !!item.tp_flag;
    const isLive = item.type === 'live';
    const contentType = (item.content_type || 'none') as string;

    // Broadcast show tag from the row metadata.
    let showTag: string | undefined = undefined;
    if (isLive) {
        showTag = 'live';
    } else if (contentType && contentType !== 'none') {
        showTag = contentType;
    } else if (tpFlag) {
        showTag = 'telemarketing';
    }

    const advisoryText = item.complianceText || '';
    const isLogoOnly = advisoryText === '__LOGO_ONLY__' || advisoryText === 'LOGO_ONLY';
    let descriptors = item.complianceDescriptors || [];
    if ((!descriptors || descriptors.length === 0) && advisoryText && !isLogoOnly) {
        descriptors = parseDescriptorsFromText(advisoryText);
    }

    const ratingExplanationText = isLogoOnly ? '' : getGreekRatingDefaultText(rating as any);
    const ratingHoldSec = settings.cgAdvisoryConfig?.ratingHoldSec ?? 30;
    const warningHoldSec = settings.cgAdvisoryConfig?.warningHoldSec ?? 30;
    const hasAdvisoryContent = (rating !== 'none' || tpFlag || isLive || (contentType && contentType !== 'none'));

    return {
        on_air: true,
        playout_mode: 'on_air',
        is_on_air: true,
        rating: rating !== 'none' ? rating : 'none',
        rating_text: isLogoOnly ? '__LOGO_ONLY__' : ratingExplanationText,
        warning_text: isLogoOnly ? '' : advisoryText,
        text: isLogoOnly ? '' : ratingExplanationText,
        custom_text: isLogoOnly ? '__LOGO_ONLY__' : ratingExplanationText,
        explanation: hasAdvisoryContent && !isLogoOnly && rating !== 'none',
        show_explanation: hasAdvisoryContent && !isLogoOnly && rating !== 'none',
        show_station_logo: true, // Station logo is ALWAYS ON!
        warnings: hasAdvisoryContent ? descriptors : [],
        durationSec: ratingHoldSec,
        hold_time: ratingHoldSec,
        warning_hold_time: warningHoldSec,
        tp: tpFlag,
        content_type: contentType,
        is_live: isLive,
        show_tag: showTag || 'none',
        styling: settings.cgAdvisoryConfig,
        customLogoSvg: svgs.customLogoSvg || undefined,
        // The name, never the bytes: this travels with every row.
        ...(svgs.customLogoImage ? { customLogoImage: svgs.customLogoImage } : {}),
        // Without any of the three the station has no logo of its own.
        ...(svgs.keepLogo ? { customLogoKeep: true } : {}),
        customLogos: Object.keys(svgs.customLogos).length > 0 ? svgs.customLogos : undefined
    };
}

/** The CasparCG layer of the page with the station logo (`playout/logo`). */
export const LOGO_LAYER = 30;

/** What the page of the logo reads. */
export interface LogoCgData {
    on_air: boolean;
    playout_mode: string;
    is_on_air: boolean;
    show_station_logo: boolean;
    tp: boolean;
    content_type: string;
    is_live: boolean;
    show_tag: string;
    styling: AdvisorySettings['cgAdvisoryConfig'];
    customLogoSvg?: string;
    customLogoImage?: string;
    customLogoKeep?: boolean;
}

/**
 * The data of the two pages: the logo with its show tag (layer 30), and the
 * badge with its texts (layer 32), told by `logo_layer` to leave the logo out.
 */
export function splitGraphicsData<T extends LogoCgData>(data: T) {
    const { customLogoSvg, customLogoImage, customLogoKeep, ...badge } = data;
    const logo: LogoCgData = {
        on_air: data.on_air,
        playout_mode: data.playout_mode,
        is_on_air: data.is_on_air,
        show_station_logo: data.show_station_logo,
        tp: data.tp,
        content_type: data.content_type,
        is_live: data.is_live,
        show_tag: data.show_tag,
        styling: data.styling,
        customLogoSvg,
        ...(customLogoImage ? { customLogoImage } : {}),
        ...(customLogoKeep ? { customLogoKeep } : {}),
    };
    return { logo, badge: { ...badge, logo_layer: LOGO_LAYER } };
}

/** No payload waits longer than this for the artwork, all of it together. */
const ARTWORK_WAIT_MS = 2_000;
/** What must not wait, as a take over a row on air, gives it only this long. */
export const ARTWORK_SOON_MS = 300;
/** A file that failed is asked for again after this, by the next payload. */
const ARTWORK_RETRY_MS = 10_000;
/** That payload gives it this long: enough for a disk, and no delay worth the name while a share is down. */
const ARTWORK_RETRY_WAIT_MS = 200;

/** One file that the settings name. */
interface Artwork {
    /** What was read last. A failure does not take it away. */
    markup?: string;
    isFresh: boolean;
    hasFailed: boolean;
    pending: Promise<void> | null;
    /** Somebody went on without it. */
    isMissed: boolean;
    askedAt: number;
    waitUntil: number;
    retryAt: number;
}

/**
 * Reads the custom SVGs once per set of paths. They used to be read from
 * disk on every item (one IPC per file per cut); now a path change or
 * `invalidate()` triggers the only re-read.
 *
 * `placeImage` answers when a picture is where CasparCG looks for it.
 *
 * A failure is not an answer: it never reads as "no logo", and a later payload
 * tries again. Until then a picture is named all the same (the page keeps what it
 * shows when one does not load), and an SVG is the one that was read last from
 * that path. When it was never read there is `keepLogo`, with the logo of before
 * for a page that is older and does not know it.
 *
 * `onLate` hears of each file that somebody went on without, when its read ends.
 */
export function createAdvisorySvgCache(
    readSvg: (path: string) => Promise<string>,
    placeImage: (image: string) => Promise<unknown>,
    onLate: (hasFailed: boolean) => void = () => {},
) {
    let cachedKey: string | null = null;
    const known = new Map<string, Artwork>();
    /** The SVG that is the station logo, or was until the settings named one that is not read yet. */
    let lastLogoSvg: string | null = null;

    /** Asks for the file if that is due. */
    function ask(name: string, read: () => Promise<string | undefined>): Artwork {
        let art = known.get(name);
        if (!art) known.set(name, art = { isFresh: false, hasFailed: false, pending: null, isMissed: false, askedAt: 0, waitUntil: 0, retryAt: 0 });
        const now = Date.now();
        if (art.isFresh || art.pending || now < art.retryAt) return art;
        const file = art;
        file.askedAt = now;
        file.waitUntil = now + (file.hasFailed ? ARTWORK_RETRY_WAIT_MS : ARTWORK_WAIT_MS);
        const pending: Promise<void> = read().then((markup) => {
            if (file.pending !== pending) {
                // Asked for again meanwhile. Until that is read, this is better than nothing.
                file.markup ??= markup;
                return;
            }
            const { isMissed } = file;
            Object.assign(file, { markup, isFresh: true, hasFailed: false, pending: null, isMissed: false });
            if (isMissed) onLate(false);
        }, (err) => {
            if (file.pending !== pending) return;
            const { isMissed } = file;
            Object.assign(file, { hasFailed: true, pending: null, isMissed: false, retryAt: Date.now() + ARTWORK_RETRY_MS });
            console.warn('[CasparCG] This artwork is not available now:', name, err);
            if (isMissed) onLate(true);
        });
        file.pending = pending;
        return file;
    }

    function namesIn({ cgAdvisoryConfig: config }: AdvisorySettings) {
        const ratingPaths = config?.customRatingSvgPaths;
        return {
            logoSvgPath: config?.customLogoSvgPath || '',
            logoImage: config?.customLogoImage || '',
            ratings: Object.entries(ratingPaths && typeof ratingPaths === 'object' ? ratingPaths : {}).filter(([, path]) => path),
        };
    }

    /** What is known of the artwork that the settings name now. It asks for nothing and waits for nothing. */
    function now(settings: AdvisorySettings): AdvisorySvgs {
        const { logoSvgPath, logoImage, ratings } = namesIn(settings);
        const markup = logoSvgPath ? known.get(logoSvgPath)?.markup : undefined;
        if (markup !== undefined || !logoSvgPath) lastLogoSvg = markup ?? null;
        const svgs: AdvisorySvgs = { customLogoSvg: lastLogoSvg, customLogos: {} };
        if (logoSvgPath && markup === undefined) svgs.keepLogo = true;
        if (logoImage) svgs.customLogoImage = logoImage;
        for (const [rating, path] of ratings) {
            const badge = known.get(path)?.markup;
            if (badge !== undefined) svgs.customLogos[rating.toUpperCase()] = badge;
        }
        return svgs;
    }

    const isPending = (name: string) => !!known.get(name)?.pending;
    /** The logo that the settings name is being read right now. */
    function isLogoLate(settings: AdvisorySettings): boolean {
        const { logoSvgPath, logoImage } = namesIn(settings);
        return isPending(logoSvgPath) || isPending(logoImage);
    }

    /** The files that the settings name, each asked for if that is due. */
    function wanted(settings: AdvisorySettings): Artwork[] {
        const { logoSvgPath, logoImage, ratings } = namesIn(settings);
        const key = JSON.stringify([logoSvgPath, ratings, logoImage]);
        if (key !== cachedKey) for (const art of known.values()) art.isFresh = false;
        cachedKey = key;

        const svg = (path: string) => ask(path, async () => readSvg(path));
        const logo = logoSvgPath ? svg(logoSvgPath) : null;
        const picture = logoImage ? ask(logoImage, async () => { await placeImage(logoImage); return undefined; }) : null;
        const badges = ratings.map(([, path]) => svg(path));
        return [logo, picture, ...badges].filter((art) => art !== null);
    }

    /** One limit for each read, however many ask. */
    async function settle(files: Artwork[], atMost = Infinity): Promise<void> {
        const now = Date.now();
        await Promise.all(files.map(async (file) => {
            const { pending } = file;
            if (!pending) return;
            const left = Math.min(file.waitUntil, file.askedAt + atMost) - now;
            if (left > 0) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, left); })]);
                clearTimeout(timer);
            }
            if (file.pending) file.isMissed = true;
        }));
    }

    return {
        now,
        isLogoLate,
        /** The artwork that the settings name when it answers: they can change while it waits. */
        async get(settings: AdvisorySettings): Promise<AdvisorySvgs> {
            await settle(wanted(settings));
            return now(settings);
        },
        /**
         * `get` for what must not wait for a disk that does not answer. `isLate`: a file is still
         * being read. `hasGap`: there is no logo to show in the place of the new one, or no SVG at all yet.
         */
        async getSoon(settings: AdvisorySettings): Promise<{ svgs: AdvisorySvgs; isLate: boolean; isLogoLate: boolean; hasGap: boolean }> {
            await settle(wanted(settings), ARTWORK_SOON_MS);
            const { ratings } = namesIn(settings);
            const svgs = now(settings);
            const hasRead = [...known.values()].some((art) => art.markup !== undefined);
            return {
                svgs,
                isLogoLate: isLogoLate(settings),
                isLate: isLogoLate(settings) || ratings.some(([, path]) => isPending(path)),
                hasGap: (!!svgs.keepLogo && !svgs.customLogoSvg) || (!hasRead && ratings.some(([, path]) => isPending(path))),
            };
        },
        /** Everything is read again, and waited for. What was read last stays as the way out. */
        invalidate() {
            cachedKey = null;
            for (const art of known.values()) Object.assign(art, { isFresh: false, hasFailed: false, pending: null, isMissed: false, retryAt: 0 });
        },
    };
}

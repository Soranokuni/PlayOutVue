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
 * that path, or `keepLogo` when it was never read.
 */
export function createAdvisorySvgCache(readSvg: (path: string) => Promise<string>, placeImage: (image: string) => Promise<unknown>) {
    let cachedKey: string | null = null;
    const known = new Map<string, Artwork>();

    /** Asks for the file if that is due. */
    function ask(name: string, read: () => Promise<string | undefined>): Artwork {
        let art = known.get(name);
        if (!art) known.set(name, art = { isFresh: false, hasFailed: false, pending: null, waitUntil: 0, retryAt: 0 });
        const now = Date.now();
        if (art.isFresh || art.pending || now < art.retryAt) return art;
        const file = art;
        file.waitUntil = now + (file.hasFailed ? ARTWORK_RETRY_WAIT_MS : ARTWORK_WAIT_MS);
        const pending: Promise<void> = read().then((markup) => {
            if (file.pending !== pending) return;
            Object.assign(file, { markup, isFresh: true, hasFailed: false, pending: null });
        }, (err) => {
            if (file.pending !== pending) return;
            Object.assign(file, { hasFailed: true, pending: null, retryAt: Date.now() + ARTWORK_RETRY_MS });
            console.warn('[CasparCG] This artwork is not available now:', name, err);
        });
        file.pending = pending;
        return file;
    }

    async function settle(files: Artwork[]): Promise<void> {
        const now = Date.now();
        await Promise.all(files.map(async ({ pending, waitUntil }) => {
            if (!pending || waitUntil <= now) return;
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitUntil - now); })]);
            clearTimeout(timer);
        }));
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
        const svgs: AdvisorySvgs = { customLogoSvg: markup ?? null, customLogos: {} };
        if (logoSvgPath && markup === undefined) svgs.keepLogo = true;
        if (logoImage) svgs.customLogoImage = logoImage;
        for (const [rating, path] of ratings) {
            const badge = known.get(path)?.markup;
            if (badge !== undefined) svgs.customLogos[rating.toUpperCase()] = badge;
        }
        return svgs;
    }

    return {
        now,
        /** The artwork that the settings name when it answers: they can change while it waits. */
        async get(settings: AdvisorySettings): Promise<AdvisorySvgs> {
            const { logoSvgPath, logoImage, ratings } = namesIn(settings);
            const key = JSON.stringify([logoSvgPath, ratings, logoImage]);
            if (key !== cachedKey) for (const art of known.values()) art.isFresh = false;
            cachedKey = key;

            const svg = (path: string) => ask(path, async () => readSvg(path));
            const logo = logoSvgPath ? svg(logoSvgPath) : null;
            const picture = logoImage ? ask(logoImage, async () => { await placeImage(logoImage); return undefined; }) : null;
            const badges = ratings.map(([, path]) => svg(path));
            await settle([logo, picture, ...badges].filter((art) => art !== null));
            return now(settings);
        },
        /** Everything is read again, and waited for. What was read last stays as the way out. */
        invalidate() {
            cachedKey = null;
            for (const art of known.values()) Object.assign(art, { isFresh: false, hasFailed: false, pending: null, retryAt: 0 });
        },
    };
}

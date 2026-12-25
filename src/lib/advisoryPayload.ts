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
    /** `assets/<sha256>.<png|webp>` next to the pages. Only when the file is there. */
    customLogoImage?: string;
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
}

/**
 * The data of the two pages: the logo with its show tag (layer 30), and the
 * badge with its texts (layer 32), told by `logo_layer` to leave the logo out.
 */
export function splitGraphicsData<T extends LogoCgData>(data: T) {
    const { customLogoSvg, customLogoImage, ...badge } = data;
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
    };
    return { logo, badge: { ...badge, logo_layer: LOGO_LAYER } };
}

/**
 * Reads the custom SVGs once per set of paths. They used to be read from
 * disk on every item (one IPC per file per cut); now a path change or
 * `invalidate()` triggers the only re-read.
 *
 * `placeImage` answers when a picture is where CasparCG looks for it, and
 * fails when it cannot be: then no payload names it.
 */
export function createAdvisorySvgCache(readSvg: (path: string) => Promise<string>, placeImage: (image: string) => Promise<unknown>) {
    let cachedKey: string | null = null;
    let cached: Promise<AdvisorySvgs> | null = null;

    async function load(settings: AdvisorySettings): Promise<AdvisorySvgs> {
        const config = settings.cgAdvisoryConfig;
        const svgs: AdvisorySvgs = { customLogoSvg: null, customLogos: {} };
        const logoSvgPath = config?.customLogoSvgPath;
        if (logoSvgPath) {
            try {
                svgs.customLogoSvg = await readSvg(logoSvgPath);
            } catch (err) {
                console.warn('[CasparCG] Failed to load custom logo SVG from:', logoSvgPath, err);
            }
        }
        const logoImage = config?.customLogoImage;
        if (logoImage) {
            try {
                await placeImage(logoImage);
                svgs.customLogoImage = logoImage;
            } catch (err) {
                console.warn('[CasparCG] The logo picture is not in the template folder:', logoImage, err);
            }
        }
        const ratingSvgPaths = config?.customRatingSvgPaths;
        if (ratingSvgPaths && typeof ratingSvgPaths === 'object') {
            for (const [key, p] of Object.entries(ratingSvgPaths)) {
                if (!p) continue;
                try {
                    svgs.customLogos[key.toUpperCase()] = await readSvg(p);
                } catch (err) {
                    console.warn(`[CasparCG] Failed to load custom rating SVG for ${key} from:`, p, err);
                }
            }
        }
        return svgs;
    }

    return {
        get(settings: AdvisorySettings): Promise<AdvisorySvgs> {
            const config = settings.cgAdvisoryConfig;
            const key = JSON.stringify([config?.customLogoSvgPath || '', config?.customRatingSvgPaths || {}, config?.customLogoImage || '']);
            if (cached && cachedKey === key) return cached;
            cachedKey = key;
            cached = load(settings);
            return cached;
        },
        invalidate() {
            cachedKey = null;
            cached = null;
        },
    };
}

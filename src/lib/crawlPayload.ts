/** What the page of the crawl (layer 33) reads from CG ADD and CG UPDATE. */
export interface CrawlPayload {
    text: string;
    badge?: string;
    /** Pixels per second. */
    speed?: number;
    emergency?: boolean;
}

export interface CrawlSettings {
    cgCrawlText?: string;
    /** Empty: the page keeps its own. */
    cgCrawlBadge?: string;
    /** 0: the page keeps its own. */
    cgCrawlSpeed?: number;
    cgCrawlEmergency?: boolean;
}

/**
 * The text, and whatever else is set. `told` is what the page on air has had from us: it keeps
 * a field that a message leaves out, so one that is no longer set goes back to the page's default.
 */
export function crawlPayload(settings: CrawlSettings, told?: CrawlPayload | null): CrawlPayload {
    const payload: CrawlPayload = { text: settings.cgCrawlText || '' };
    if (settings.cgCrawlBadge?.trim()) payload.badge = settings.cgCrawlBadge;
    else if (told?.badge !== undefined) payload.badge = 'LIVE';
    if (settings.cgCrawlSpeed) payload.speed = settings.cgCrawlSpeed;
    else if (told?.speed !== undefined) payload.speed = 120;
    if (settings.cgCrawlEmergency) payload.emergency = true;
    else if (told?.emergency !== undefined) payload.emergency = false;
    return payload;
}

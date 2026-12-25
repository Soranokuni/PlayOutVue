import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crawlPayload } from '../crawlPayload';

const page = (root: string) => readFileSync(resolve(__dirname, '../../..', root, 'templates/playout/crawl.html'));

describe('crawlPayload', () => {
    it('is the text and nothing else, unless something else is set', () => {
        expect(crawlPayload({ cgCrawlText: 'a' })).toEqual({ text: 'a' });
        expect(crawlPayload({ cgCrawlText: 'a', cgCrawlBadge: ' ', cgCrawlSpeed: 0, cgCrawlEmergency: false })).toEqual({ text: 'a' });
        expect(crawlPayload({})).toEqual({ text: '' });
    });

    it('carries what is set', () => {
        expect(crawlPayload({ cgCrawlText: 'a', cgCrawlBadge: 'NEWS', cgCrawlSpeed: 60, cgCrawlEmergency: true }))
            .toEqual({ text: 'a', badge: 'NEWS', speed: 60, emergency: true });
    });

    it('takes back only what the page was told', () => {
        expect(crawlPayload({ cgCrawlText: 'a' }, { text: 'b', emergency: true })).toEqual({ text: 'a', emergency: false });
        expect(crawlPayload({ cgCrawlText: 'a', cgCrawlSpeed: 60 }, { text: 'b', badge: 'NEWS', speed: 90 }))
            .toEqual({ text: 'a', badge: 'LIVE', speed: 60 });
    });

    it('takes back to what the page itself starts with', () => {
        const source = page('public').toString();
        const { badge, speed } = crawlPayload({}, { text: '', badge: 'x', speed: 1 });
        expect(source).toContain(`let badgeText = '${badge}'`);
        expect(source).toContain(`let speedPixelsPerSec = ${speed};`);
    });

    it('goes to a page that is the same in both folders', () => {
        expect(page('public').equals(page('src/assets'))).toBe(true);
    });
});

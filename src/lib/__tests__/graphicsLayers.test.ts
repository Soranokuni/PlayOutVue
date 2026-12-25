import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { graphicsModeFor, isLogoPage, layerAnswer, pageDraws, pagesAfterConnect, rowGraphicsActions } from '../graphicsLayers';
import { advisoryStyleKey, buildAdvisoryCgData, createAdvisorySvgCache, NO_ADVISORY_SVGS, splitGraphicsData } from '../advisoryPayload';

const info = (producer: string, path = '') =>
    `201 INFO OK\r\n<layer><foreground><producer>${producer}</producer><file><path>${path}</path></file></foreground><background><producer>empty</producer></background></layer>`;
const data = buildAdvisoryCgData(
    { type: 'video', complianceRating: '16', complianceDescriptors: ['violence'], content_type: 'movie', tp_flag: true } as any,
    { cgAdvisoryConfig: { ratingHoldSec: 20, accentColor: '#111' } },
    { customLogoSvg: '<svg id="logo"/>', customLogos: { 16: '<svg id="badge"/>' } },
);

describe('which page draws the logo', () => {
    it('splits only our own template, and only when the files of the engine allow it', () => {
        const files = (split: boolean) => ({ split, reason: 'why' });
        expect(graphicsModeFor('playout/advisory', files(true)).mode).toBe('split');
        expect(graphicsModeFor('playout/advisory', files(false))).toEqual({ mode: 'combined', reason: 'why' });
        expect(graphicsModeFor('playout/advisory', null).mode).toBe('combined');
        expect(graphicsModeFor('playout/advisory', undefined).mode).toBe('combined');
        expect(graphicsModeFor('station/rating', files(true)).mode).toBe('combined');
    });

    it('knows our logo page by its producer and its address', () => {
        expect(isLogoPage(info('html', 'file://D:/CasparCG/template/playout/logo.html'))).toBe(true);
        expect(isLogoPage(info('html', 'file://D:\\CasparCG\\template\\playout\\logo.html'))).toBe(true);
        for (const other of [
            info('html', 'file://D:/CasparCG/template/playout/advisory.html'),
            info('html', 'file://D:/CasparCG/template/station/logo.html'),
            info('html', 'http://x/mylogo.html'),
            info('image', 'D:/media/playout/logo.html.png'),
            info('empty'), '', '404 INFO FAILED',
        ]) expect(isLogoPage(other), other).toBe(false);
    });

    // From the engine of the rig (fork 6dee72e0), while nothing plays on layer 10.
    const channel = `201 INFO OK\r\n<?xml version="1.0" encoding="utf-8"?>
<channel>
   <format>1080i5000</format>
   <stage>
      <frame>1767</frame>
      <layer>
         <layer_10>
            <event>
               <onair>e2b8a450-ad50-4319-95ca-c43ae078c187</onair>
               <seq>20</seq>
            </event>
         </layer_10>
         <layer_30>
            <background>
               <producer>empty</producer>
            </background>
            <foreground>
               <file>
                  <path>file://D:/aether-rig/run/engine/template/playout/logo.html</path>
               </file>
               <paused>false</paused>
               <producer>html</producer>
            </foreground>
         </layer_30>
         <layer_32>
            <background>
               <producer>empty</producer>
            </background>
            <foreground>
               <file>
                  <path>file://D:/aether-rig/run/engine/template/playout/advisory.html</path>
               </file>
               <paused>false</paused>
               <producer>html</producer>
            </foreground>
         </layer_32>
      </layer>
   </stage>
</channel>
`;
    it('reads one layer from the answer of the engine, which is always about all of them', () => {
        expect(isLogoPage(layerAnswer(channel, 30))).toBe(true);
        expect(layerAnswer(channel, 32)).toContain('playout/advisory.html');
        expect(layerAnswer(channel, 32)).not.toContain('logo.html');
        // Empty: with only the events of its last clip, never used, and a number that starts the same.
        for (const layer of [10, 20, 3]) expect(layerAnswer(channel, layer), String(layer)).toBe('<foreground><producer>empty</producer></foreground>');
        // Only waiting is not playing.
        const waiting = '<channel><stage><layer><layer_10><background><producer>ffmpeg</producer></background></layer_10></layer></stage></channel>';
        expect(layerAnswer(waiting, 10)).toContain('empty');
        // An answer about one layer, or none at all.
        // Cut off: what came counts, and the rest is not known.
        const cut = channel.slice(0, channel.indexOf('</layer_30>') + '</layer_30>'.length);
        expect(isLogoPage(layerAnswer(cut, 30))).toBe(true);
        expect(layerAnswer(cut, 32)).toBe('');
        for (const other of [info('html', 'x'), '', '404 INFO FAILED']) expect(layerAnswer(other, 32)).toBe(other);
    });

    const known = (mode: 'split' | 'combined', logoLoaded: boolean, badgeLoaded: boolean) => ({ mode, logoLoaded, badgeLoaded });
    const fresh = known('combined', false, false);
    it.each([
        ['both pages run', fresh, 'present', 'present', true, false, known('split', true, true)],
        ['an older page runs alone', fresh, 'present', 'empty', false, false, known('combined', false, true)],
        ['the station has its own picture on 30', fresh, 'present', 'present', false, false, known('combined', false, true)],
        ['only the logo runs', fresh, 'empty', 'present', true, false, known('split', true, false)],
        ['nothing runs', fresh, 'empty', 'empty', false, true, known('combined', false, false)],
        ['nothing runs in a new engine', known('split', true, true), 'empty', 'empty', false, true, known('split', false, false)],
        ['a new engine that does not say', known('split', true, true), 'unknown', 'unknown', false, true, known('split', false, false)],
        ['the same engine that does not say', known('split', true, true), 'unknown', 'unknown', false, false, known('split', true, true)],
        ['the same engine, and 30 is another picture now', known('split', true, true), 'unknown', 'present', false, false, known('combined', false, true)],
    ] as const)('after a connect: %s', (_what, before, badge, logo, logoIsOurs, freshEngine, after) => {
        expect(pagesAfterConnect(before, { badge, logo, logoIsOurs }, freshEngine)).toEqual(after);
    });
});

describe('what each page gets', () => {
    it('leaves the data of one page as they were', () => {
        const [only, ...rest] = pageDraws('combined', data, 'playout/advisory', 'a');
        expect(rest).toEqual([]);
        expect(only).toEqual({ page: 'badge', layer: 32, template: 'playout/advisory', data });
        expect(only!.data).not.toHaveProperty('logo_layer');
        expect(only!.data).not.toHaveProperty('row');
    });

    it('cuts the data in two: the logo has no rating, the badge no logo', () => {
        const before = JSON.stringify(data);
        const { logo, badge } = splitGraphicsData(data);
        expect(JSON.stringify(data)).toBe(before);
        expect(Object.keys(logo).sort()).toEqual([
            'content_type', 'customLogoSvg', 'is_live', 'is_on_air', 'on_air', 'playout_mode', 'show_station_logo', 'show_tag', 'styling', 'tp',
        ]);
        expect(logo).toMatchObject({ show_tag: 'movie', content_type: 'movie', tp: true, customLogoSvg: '<svg id="logo"/>', styling: data.styling });
        const { customLogoSvg: _logo, ...others } = data;
        expect(badge).toEqual({ ...others, logo_layer: 30 });
        expect(badge).not.toHaveProperty('customLogoSvg');
    });

    it('names a logo picture only on the page that draws it, and only when there is one', () => {
        const withImage = buildAdvisoryCgData({ type: 'video' } as any, {}, { ...NO_ADVISORY_SVGS, customLogoImage: 'assets/x.png' });
        const { logo, badge } = splitGraphicsData(withImage);
        expect(logo.customLogoImage).toBe('assets/x.png');
        expect(badge).not.toHaveProperty('customLogoImage');
        expect(data).not.toHaveProperty('customLogoImage');
        expect(splitGraphicsData(data).logo).not.toHaveProperty('customLogoImage');
    });

    it('gives the row only to the badge, and only when there is one', () => {
        const rows = (row?: string) => pageDraws('split', data, 'playout/advisory', row).map((draw) => [draw.layer, (draw.data as any).row]);
        expect(rows('a:t3')).toEqual([[30, undefined], [32, 'a:t3']]);
        expect(rows()).toEqual([[30, undefined], [32, undefined]]);
        expect(pageDraws('split', data, 'playout/advisory')[1]!.data).not.toHaveProperty('row');
    });

    it('builds the lines of a row for every state of the two pages', () => {
        const lines = (mode: 'split' | 'combined', logo: boolean, badge: boolean) => {
            const { actions, ...flags } = rowGraphicsActions(1, pageDraws(mode, data, 'playout/advisory'), { logo, badge });
            return [actions.map((a) => (a.kind === 'command' ? a.cmd : `${a.kind} ${a.layer}`)).join(', '), flags];
        };
        const flags = (addsLogo: boolean, addsBadge: boolean, clearsLogo = false) => ({ addsLogo, addsBadge, clearsLogo });
        const legacy = 'CLEAR 1-31, CLEAR 1-34';
        expect(lines('combined', false, false)).toEqual([`${legacy}, CLEAR 1-32, cgAdd 32`, flags(false, true)]);
        expect(lines('combined', false, true)).toEqual([`${legacy}, cgUpdate 32`, flags(false, false)]);
        expect(lines('combined', true, false)).toEqual([`${legacy}, CLEAR 1-30, CLEAR 1-32, cgAdd 32`, flags(false, true, true)]);
        expect(lines('split', false, false)).toEqual([`${legacy}, CLEAR 1-30, cgAdd 30, CLEAR 1-32, cgAdd 32`, flags(true, true)]);
        expect(lines('split', true, false)).toEqual([`${legacy}, cgUpdate 30, CLEAR 1-32, cgAdd 32`, flags(false, true)]);
        expect(lines('split', false, true)).toEqual([`${legacy}, CLEAR 1-30, cgAdd 30, cgUpdate 32`, flags(true, false)]);
        expect(lines('split', true, true)).toEqual([`${legacy}, cgUpdate 30, cgUpdate 32`, flags(false, false)]);
    });

    it('keeps the key of a design apart from the mode', () => {
        expect(advisoryStyleKey({}, NO_ADVISORY_SVGS)).toBe(advisoryStyleKey({ cgAdvisoryConfig: null }, NO_ADVISORY_SVGS));
    });
});

describe('the artwork that the settings name', () => {
    const image = 'assets/x.png';

    it('asks for the picture once', async () => {
        const place = vi.fn().mockResolvedValue(null);
        const cache = createAdvisorySvgCache(async () => '', place);
        expect((await cache.get({ cgAdvisoryConfig: { customLogoImage: image } })).customLogoImage).toBe(image);
        await cache.get({ cgAdvisoryConfig: { customLogoImage: image } });
        expect(place).toHaveBeenCalledTimes(1);
        // Removed, and a deploy that asks again.
        expect(await cache.get({ cgAdvisoryConfig: { customLogoImage: '' } })).toEqual(NO_ADVISORY_SVGS);
        cache.invalidate();
        await cache.get({ cgAdvisoryConfig: { customLogoImage: image } });
        expect(place).toHaveBeenCalledTimes(2);
    });

    describe('that cannot be had now', () => {
        const svg = 'C:/logo.svg';
        let isDown = false;
        const file = vi.fn(async (path: string): Promise<string> => {
            if (isDown) throw new Error('the share is down');
            return `<svg>${path}</svg>`;
        });
        beforeEach(() => {
            vi.useFakeTimers();
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            isDown = false;
            file.mockClear();
        });
        afterEach(() => {
            vi.restoreAllMocks();
            vi.useRealTimers();
        });
        const withLogo = (config: Record<string, unknown>) => ({ cgAdvisoryConfig: config });
        /** The answer, and how long it took. */
        const timed = async <T>(asked: Promise<T>) => {
            const start = Date.now();
            let took = -1;
            void asked.then(() => { took = Date.now() - start; });
            for (let i = 0; i < 60 && took < 0; i++) await vi.advanceTimersByTimeAsync(i ? 50 : 0);
            return { answer: await asked, took };
        };

        it('is a picture that is named all the same, and put in place by a later payload', async () => {
            isDown = true;
            const cache = createAdvisorySvgCache(file, file);
            const settings = withLogo({ customLogoImage: image });
            expect((await cache.get(settings)).customLogoImage).toBe(image);
            await cache.get(settings);
            expect(file).toHaveBeenCalledTimes(1);
            isDown = false;
            await vi.advanceTimersByTimeAsync(10_000);
            expect((await cache.get(settings)).customLogoImage).toBe(image);
            await cache.get(settings);
            expect(file).toHaveBeenCalledTimes(2);
        });

        it('is an SVG of which the last markup stays, and one never read is not "no logo"', async () => {
            const cache = createAdvisorySvgCache(file, file);
            const settings = withLogo({ customLogoSvgPath: svg, customRatingSvgPaths: { k: 'C:/k.svg' } });
            isDown = true;
            expect(await cache.get(settings)).toEqual({ customLogoSvg: null, customLogos: {}, keepLogo: true });
            await vi.advanceTimersByTimeAsync(10_000);
            isDown = false;
            const read = await cache.get(settings);
            expect(read).toEqual({ customLogoSvg: `<svg>${svg}</svg>`, customLogos: { K: '<svg>C:/k.svg</svg>' } });
            // A deploy asks again, and the share is down.
            isDown = true;
            cache.invalidate();
            expect(await cache.get(settings)).toEqual(read);
            // Another one that cannot be read: the logo of before, which is the one on air.
            const other = { customLogoSvgPath: 'C:/other.svg' };
            expect(await cache.get(withLogo(other))).toEqual({ customLogoSvg: read.customLogoSvg, customLogos: {}, keepLogo: true });
            // And none is none, also for what comes after it.
            expect(await cache.get(withLogo({ customLogoSvgPath: '' }))).toEqual(NO_ADVISORY_SVGS);
            expect(await cache.get(withLogo(other))).toEqual({ customLogoSvg: null, customLogos: {}, keepLogo: true });
        });

        it('holds the first payload for 2 s at most, all files together, and the next ones hardly', async () => {
            const never = vi.fn(() => new Promise<string>(() => {}));
            const cache = createAdvisorySvgCache(never, never);
            const settings = withLogo({ customLogoSvgPath: svg, customLogoImage: image, customRatingSvgPaths: { k: 'C:/k.svg', 8: 'C:/8.svg' } });
            const [first, second] = await Promise.all([timed(cache.get(settings)), timed(cache.get(settings))]);
            expect(first.answer).toEqual({ customLogoSvg: null, customLogos: {}, customLogoImage: image, keepLogo: true });
            for (const { took } of [first, second]) expect(took).toBeLessThanOrEqual(2_050);
            for (let row = 0; row < 5; row++) {
                expect((await timed(cache.get(settings))).took).toBe(0);
                await vi.advanceTimersByTimeAsync(30_000);
            }
            expect(never).toHaveBeenCalledTimes(4);

            // One that gives up by itself after 2 s, as `graphics_logo_image` does.
            const slow = vi.fn(() => new Promise<string>((_, fail) => setTimeout(() => fail(new Error('too late')), 2_000)));
            const other = createAdvisorySvgCache(slow, slow);
            expect((await timed(other.get(withLogo({ customLogoImage: image })))).took).toBeLessThanOrEqual(2_050);
            for (let row = 0; row < 3; row++) {
                await vi.advanceTimersByTimeAsync(30_000);
                expect((await timed(other.get(withLogo({ customLogoImage: image })))).took).toBeLessThanOrEqual(250);
            }
            expect(slow).toHaveBeenCalledTimes(4);
        });

        it('tells the page of the logo, and only that one', () => {
            const kept = buildAdvisoryCgData({ type: 'video' } as any, {}, { ...NO_ADVISORY_SVGS, keepLogo: true });
            expect(splitGraphicsData(kept).logo.customLogoKeep).toBe(true);
            expect(splitGraphicsData(kept).badge).not.toHaveProperty('customLogoKeep');
            for (const page of Object.values(splitGraphicsData(data))) expect(page).not.toHaveProperty('customLogoKeep');
        });
    });
});

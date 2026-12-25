import { describe, it, expect } from 'vitest';
import { graphicsModeFor, isLogoPage, layerAnswer, pageDraws, pagesAfterConnect, rowGraphicsActions } from '../graphicsLayers';
import { advisoryStyleKey, buildAdvisoryCgData, NO_ADVISORY_SVGS, splitGraphicsData } from '../advisoryPayload';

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

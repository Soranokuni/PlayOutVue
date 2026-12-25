// @vitest-environment happy-dom
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { buildAdvisoryCgData, NO_ADVISORY_SVGS } from '../advisoryPayload';

/**
 * On-air guard tests for the CG advisory template.
 *
 * These pin the three defects that made transmission differ from what the
 * operator approved in the studio:
 *
 *  - a single window.update() fanned out into five to seven timeline builds,
 *    so the stage visibly restarted mid-update;
 *  - the styling pass ran renderStationSubtitle() a second time and killed the
 *    show-tag dot -> line -> tag animation that had just started, so the
 *    signature entry almost never played on air;
 *  - the web fonts came from Google Fonts, which the render host cannot reach.
 *
 * The template is loaded into happy-dom with GSAP stubbed. Counters come from
 * window.__cgDebug, which only exists when a harness creates it before load.
 */

const templates = path.resolve(__dirname, '../../../public/templates/playout');

interface CgDebug {
    updates: number;
    timelineBuilds: number;
    subtitleRenders: number;
}

declare global {
    /** Counter bag the harness installs before the template's scripts run. */
    var __cgDebug: CgDebug | undefined;
}

/** Minimal chainable GSAP stand-in: the template only ever builds and drives timelines. */
function installGsapStub() {
    const timeline = () => {
        const tl: Record<string, unknown> = {};
        const chain = () => tl;
        for (const m of ['to', 'from', 'fromTo', 'set', 'add', 'addLabel', 'call', 'restart', 'play', 'pause', 'kill', 'seek', 'eventCallback']) {
            tl[m] = chain;
        }
        tl.progress = () => 0;
        tl.totalDuration = () => 0;
        tl.duration = () => 0;
        tl.timeScale = chain;
        return tl;
    };
    const noop = () => undefined;
    (globalThis as Record<string, unknown>).gsap = {
        timeline,
        to: noop,
        from: noop,
        fromTo: noop,
        set: noop,
        killTweensOf: noop,
        registerPlugin: noop,
        ticker: { add: noop, remove: noop },
    };
}

/**
 * Loads the template's markup and evaluates its inline scripts, skipping the
 * DOMContentLoaded init (which would hit the network for the default preset).
 */
function loadTemplate(file: string) {
    const html = fs.readFileSync(path.join(templates, file), 'utf-8');

    const markup = html.replace(/<script[\s\S]*?<\/script>/gi, '');
    const inner = markup
        .replace(/^[\s\S]*?<html[^>]*>/i, '')
        .replace(/<\/html>[\s\S]*$/i, '');
    document.documentElement.innerHTML = inner;

    installGsapStub();
    globalThis.__cgDebug = { updates: 0, timelineBuilds: 0, subtitleRenders: 0 };

    // Only the template's own inline blocks; vendor/gsap.min.js has a src.
    const blocks = Array.from(html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)).map((m) => m[1]);
    for (const code of blocks) {
        // eslint-disable-next-line no-new-func -- evaluating the template under test
        new Function(code).call(globalThis);
    }
}

// The page CasparCG loads, and the Studio, whose preview promises the same.
describe.each(['advisory.html', 'advisory_studio.html'])('CG advisory: on-air runtime of %s', (file) => {
    beforeAll(() => {
        loadTemplate(file);
    });

    it('exposes the CasparCG layer 32 contract', () => {
        expect(typeof (window as unknown as { update?: unknown }).update).toBe('function');
        expect(typeof (window as unknown as { play?: unknown }).play).toBe('function');
        expect(typeof (window as unknown as { stop?: unknown }).stop).toBe('function');
    });

    it('renders the station subtitle exactly once per update, styling or not', () => {
        // The reproduction from the audit: PlayOut always sends `styling`, and
        // the styling pass used to kill the show-tag animation started a few
        // lines earlier in the same update.
        globalThis.__cgDebug = { updates: 0, timelineBuilds: 0, subtitleRenders: 0 };
        (window as unknown as { update: (d: unknown) => void }).update({
            show_tag: 'live',
            styling: { logoShape: 'squircle' },
        });

        expect(globalThis.__cgDebug!.updates).toBe(1);
        expect(globalThis.__cgDebug!.subtitleRenders).toBe(1);
    });

    it('builds the timeline exactly once per update', () => {
        globalThis.__cgDebug = { updates: 0, timelineBuilds: 0, subtitleRenders: 0 };
        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '16',
            warnings: ['violence'],
            show_tag: 'movie',
            styling: {
                logoShape: 'circle',
                themeName: 'matte-slate',
                anchorPosition: 'top-left',
                fontFamily: 'inter',
                logoSize: 92,
                badgeSizePx: 50,
            },
        });

        expect(globalThis.__cgDebug!.timelineBuilds).toBe(1);
    });

    it('applies the operator logo position instead of snapping to the margin corner', () => {
        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '12',
            styling: { logoTopPx: 140, logoLeftPx: 220 },
        });

        const root = document.documentElement;
        expect(root.style.getPropertyValue('--cg-logo-top').trim()).toBe('140px');
        expect(root.style.getPropertyValue('--cg-logo-left').trim()).toBe('220px');
    });

    it('applies the banner type scale the preset has always carried', () => {
        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '18',
            styling: {
                explanationFontSizePx: 15,
                warningBodyFontSizePx: 14,
                warningLeadFontSizePx: 11.5,
                warningIconSizePx: 34,
            },
        });

        const root = document.documentElement;
        expect(root.style.getPropertyValue('--cg-explanation-font-size').trim()).toBe('15px');
        expect(root.style.getPropertyValue('--cg-warning-body-font-size').trim()).toBe('14px');
        expect(root.style.getPropertyValue('--cg-warning-lead-font-size').trim()).toBe('11.5px');
        expect(root.style.getPropertyValue('--cg-warning-icon-size').trim()).toBe('34px');
    });

    it('lets a badge colour override beat the blueprint, and a new blueprint take it back', () => {
        (window as unknown as { update: (d: unknown) => void }).update({
            styling: { themeName: 'frosted', badgeTint: '#ffcc00', badgeRim: '#221100' },
        });
        expect(document.documentElement.style.getPropertyValue('--badge-fill').trim()).toBe('#ffcc00');
        expect(document.documentElement.style.getPropertyValue('--badge-stroke').trim()).toBe('#221100');

        (window as unknown as { update: (d: unknown) => void }).update({
            styling: { themeName: 'matte-slate' },
        });
        expect(document.documentElement.style.getPropertyValue('--badge-fill').trim()).not.toBe('#ffcc00');
    });

    it('turns the virtual light angle into real gradient coordinates', () => {
        const grad = document.getElementById('sitia-convex-surface')!;
        (window as unknown as { update: (d: unknown) => void }).update({
            styling: { lightAngleDeg: 135 },
        });
        // 135deg must reproduce the original static gradient exactly, so the
        // shipped look is unchanged by wiring the slider up.
        expect(grad.getAttribute('x1')).toBe('10.00%');
        expect(grad.getAttribute('y1')).toBe('10.00%');
        expect(grad.getAttribute('x2')).toBe('90.00%');
        expect(grad.getAttribute('y2')).toBe('90.00%');

        (window as unknown as { update: (d: unknown) => void }).update({
            styling: { lightAngleDeg: 315 },
        });
        expect(grad.getAttribute('x1')).toBe('90.00%');
        expect(grad.getAttribute('y1')).toBe('90.00%');
    });

    it('renders the per-rating custom badge SVGs PlayOut has always been sending', () => {
        // Audit 2.3.5: customLogos was accepted into currentConfig and rendered
        // nowhere, so an operator who configured a custom badge saw the
        // built-in stencil go to air instead.
        const host = document.getElementById('rating-badge-container')!;

        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '16',
            customLogos: { '16': '<svg viewBox="0 0 52 52"><rect width="52" height="52" fill="#ff0000"/></svg>' },
        });
        expect(host.querySelector('[data-custom-rating-svg]')).toBeTruthy();
        expect(host.getAttribute('data-custom-rating')).toBe('16');

        // A rating with no custom SVG gets the built-in stencil back.
        (window as unknown as { update: (d: unknown) => void }).update({ rating: '12' });
        expect(host.querySelector('[data-custom-rating-svg]')).toBeNull();
    });

    it('sanitises a custom badge SVG before it reaches the on-air DOM', () => {
        // The markup comes off disk via read_svg_file, so it is untrusted.
        const host = document.getElementById('rating-badge-container')!;
        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '18',
            customLogos: {
                '18': '<svg viewBox="0 0 52 52"><script>fetch("//evil")</script>'
                    + '<a href="javascript:alert(1)"><rect width="52" height="52" onload="alert(2)"/></a></svg>',
            },
        });
        const rendered = host.querySelector('[data-custom-rating-svg]');
        if (rendered) {
            expect(rendered.querySelector('script')).toBeNull();
            expect(rendered.innerHTML).not.toContain('javascript:');
            expect(rendered.innerHTML).not.toContain('onload');
        }
    });

    it('renders the artwork a preset carries, and puts the built-in back when it stops', () => {
        // A preset generated by the AI designer brings its own badge, glyphs
        // and tag icons. They arrive inside styling.assets like any other
        // preset field, and are re-sanitised here because a preset is a file
        // anyone can edit.
        const badge = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52">'
            + '<defs><mask id="badge-stencil-mask"><rect width="52" height="52" fill="#ffffff"/>'
            + '<text id="stencil-text" x="26" y="26">16</text></mask></defs>'
            + '<rect width="52" height="52" fill="#993300" mask="url(#badge-stencil-mask)"/></svg>';

        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '16',
            styling: { themeName: 'frosted', assets: { badgeSvg: badge } },
        });

        const host = document.getElementById('rating-badge-container')!;
        expect(host.querySelector('[data-preset-asset]'), 'the preset artwork should be on the canvas').toBeTruthy();
        const builtIn = host.querySelector('#badge-svg') as HTMLElement | null;
        expect(builtIn && builtIn.style.display).toBe('none');

        (window as unknown as { update: (d: unknown) => void }).update({
            rating: '16',
            styling: { themeName: 'frosted', assets: {} },
        });
        expect(host.querySelector('[data-preset-asset]'), 'and be gone once the preset stops carrying it').toBeNull();
        expect(builtIn && builtIn.style.display).toBe('');
    });

    it('tags the new content types, and runs ads clean unless the studio switches them on', () => {
        const update = (window as unknown as { update: (d: unknown) => void }).update;
        const activeTag = () => (document.getElementById('sel-active-tag-icon') as HTMLSelectElement).value;
        const tagText = (key: string) => (document.getElementById('txt-tag-' + key) as HTMLInputElement).value;

        update({ content_type: 'kids', show_tag: 'kids', styling: {} });
        expect(activeTag()).toBe('kids');
        expect(tagText('kids')).toBe('KID LAND');

        // Spots, promos and idents run without a tag by default.
        update({ content_type: 'spot', show_tag: 'spot', styling: {} });
        expect(activeTag()).toBe('none');

        // Switched on in the studio, the same spot carries its tag -- decided
        // from this update's styling, before that styling reaches the state.
        update({ content_type: 'spot', show_tag: 'spot', styling: { tagEnabled: { spot: true } } });
        expect(activeTag()).toBe('spot');

        // And a normally tagged type can be switched off.
        update({ content_type: 'movie', show_tag: 'movie', styling: { tagEnabled: { movie: false } } });
        expect(activeTag()).toBe('none');
    });

    describe('the rating on air comes from the row, never from a setting of the studio', () => {
        const update = (data: unknown) => (window as unknown as { update: (d: unknown) => void }).update(data);
        const shows = () => ({
            badge: document.getElementById('advisory-stage')!.style.display !== 'none',
            logo: document.getElementById('station-logo-stage')!.style.display !== 'none',
            number: document.getElementById('stencil-text')!.textContent,
            words: document.querySelector('#slot-primary .advisory-text')?.textContent ?? null,
        });
        const WORDS: Record<string, string> = {
            k: 'ΚΑΤΑΛΛΗΛΟ ΓΙΑ ΟΛΟΥΣ',
            8: 'ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ 8 ΕΤΩΝ',
            12: 'ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ 12 ΕΤΩΝ',
            16: 'ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ 16 ΕΤΩΝ',
            18: 'ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ 18 ΕΤΩΝ',
        };
        const FIXED = WORDS[16]!;
        const row = (rating: string, styling: object, over: object = {}) => buildAdvisoryCgData(
            { type: 'media', complianceRating: rating, complianceText: '', complianceDescriptors: [], ...over } as any,
            { cgAdvisoryConfig: styling as any },
            NO_ADVISORY_SVGS,
        );
        const modes = ['combo', 'rating', 'logo'];

        for (const from of modes) for (const to of modes) for (const customText of ['', FIXED]) {
            it(`${from} then ${to}, ${customText ? 'fixed text' : 'no fixed text'}`, () => {
                for (const rating of Object.keys(WORDS)) {
                    for (const displayMode of [from, to]) {
                        const styling = { displayMode, customText };
                        const number = rating === 'k' ? 'Κ' : rating; // the badge has a Greek Κ
                        update(row(rating, styling));
                        expect(shows(), `${rating}, ${displayMode}`).toEqual({ badge: true, logo: true, number, words: WORDS[rating] });

                        // The badge alone keeps its badge, and has no words.
                        update(row(rating, styling, { complianceText: '__LOGO_ONLY__' }));
                        expect(shows(), `${rating}, badge only, ${displayMode}`).toEqual({ badge: true, logo: true, number, words: null });

                        // With a warning the explanation is still that of the rating.
                        update(row(rating, styling, { complianceText: 'ΠΕΡΙΕΧΕΙ ΣΚΗΝΕΣ ΒΙΑΣ', complianceDescriptors: ['violence'] }));
                        expect(shows(), `${rating}, violence, ${displayMode}`).toEqual({ badge: true, logo: true, number, words: WORDS[rating] });
                        expect(document.getElementById('slot-warning-violence')).not.toBeNull();

                        // A row without a rating shows the logo alone.
                        update(row('none', styling));
                        expect(shows(), `none, ${displayMode}`).toMatchObject({ badge: false, logo: true, words: null });
                    }
                }
            });
        }

        // The AI designer draws a badge with a numeral in it, as an example.
        const drawnFor = (rating: string, stencil = 'stencil-text') => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52">'
            + '<defs><mask id="badge-stencil-mask"><rect width="52" height="52" fill="#ffffff"/>'
            + `<text id="${stencil}" x="26" y="26">${rating}</text></mask></defs>`
            + '<rect width="52" height="52" fill="#993300" mask="url(#badge-stencil-mask)"/>'
            + `<text x="26" y="26" fill="none">${rating}</text></svg>`;
        const drawn = () => document.querySelector('#rating-badge-container [data-preset-asset]');
        const builtInShown = () => (document.querySelector('#badge-svg') as HTMLElement).style.display !== 'none';

        it('shows in the badge a preset draws too', () => {
            for (const rating of Object.keys(WORDS)) {
                update(row(rating, { assets: { badgeSvg: drawnFor('16') } }));
                const number = rating === 'k' ? 'Κ' : rating;
                expect([...drawn()!.querySelectorAll('text')].map((t) => t.textContent)).toEqual([number, number]);
                // Its mask is its own, not the one of the hidden built-in badge.
                const mask = drawn()!.querySelector('mask')!.id;
                expect(document.querySelectorAll(`#${mask}`)).toHaveLength(1);
                expect(drawn()!.querySelector('rect[mask]')!.getAttribute('mask')).toBe(`url(#${mask})`);
            }
        });

        it('takes the badge of one preset away with the next', () => {
            update(row('12', { assets: { badgeSvg: drawnFor('16') } }));
            update(row('12', {}));
            expect(drawn()).toBeNull();
            expect(builtInShown()).toBe(true);
        });

        it('shows the built-in badge when the drawn one has no place for the number', () => {
            update(row('12', { assets: { badgeSvg: drawnFor('16') } }));
            update(row('12', { assets: { badgeSvg: drawnFor('16', 'other') } }));
            expect(drawn()).toBeNull();
            expect(builtInShown()).toBe(true);
        });

        it('refuses a number that is drawn as a shape', () => {
            const shape = drawnFor('16').replace(/<text id="stencil-text"[^>]*>16<\/text>/, '<path id="stencil-text" d="M0 0h9v9z"/>');
            update(row('12', { assets: { badgeSvg: shape } }));
            expect(drawn()).toBeNull();
            expect(builtInShown()).toBe(true);
        });

        it('keeps the place and the size of the number', () => {
            const spans = drawnFor('16').replace('>16</text></mask>', '><tspan x="26" y="35" font-size="26">1</tspan><tspan>6</tspan></text></mask>')
                .replace('fill="none">16<', 'fill="none">16+<') + '';
            update(row('12', { assets: { badgeSvg: spans.replace('</svg>', '<text/></svg>') } }));
            const texts = [...drawn()!.querySelectorAll('text')];
            expect(texts.map((t) => t.textContent)).toEqual(['12', '12', '']);
            expect(texts[0]!.querySelector('tspan')!.getAttribute('font-size')).toBe('26');
        });

        it.each([
            ['16<tspan font-size="14" dy="-8">+</tspan>', 'text'],
            ['1<tspan>6</tspan>', 'text'],
            ['<tspan x="26">1<tspan>6</tspan></tspan>', 'tspan'],
            ['<tspan font-size="9"> </tspan><tspan x="26">16</tspan><tspan>+</tspan>', 'tspan'],
            ['\n<tspan x="26">1</tspan>\n<tspan>6</tspan>\n', 'tspan'],
            ['<!-- 16 in black --><tspan x="26">16</tspan>', 'tspan'],
            ['<tspan font-weight="800"><tspan x="26">16</tspan></tspan>', 'tspan'],
            ['', 'text'],
        ])('leaves nothing of the number it was drawn with: %s', (inside, holder) => {
            const badge = drawnFor('').replaceAll('></text>', `>${inside}</text>`);
            update(row('12', { assets: { badgeSvg: badge } }));
            const texts = [...drawn()!.querySelectorAll('text')];
            expect(texts.map((t) => t.textContent)).toEqual(inside ? ['12', '12'] : ['12', '']);
            expect(texts[0]!.innerHTML.includes('<tspan')).toBe(holder === 'tspan');
            if (holder === 'tspan') expect(texts[0]!.querySelector('tspan[x="26"]')!.textContent).toBe('12');
        });

        it("gives the station's own drawing its own mask", () => {
            const copied = drawnFor('12').replace('<svg ', '<svg data-preset-asset="a1" ');
            update({ ...row('12', {}), customLogos: { 12: copied } });
            const station = document.querySelector('[data-custom-rating-svg]') as SVGElement;
            const mask = station.querySelector('mask')!.id;
            expect(document.querySelectorAll(`#${mask}`)).toHaveLength(1);
            expect(station.querySelector('rect[mask]')!.getAttribute('mask')).toBe(`url(#${mask})`);
            expect(station.style.display).not.toBe('none');
            expect(builtInShown()).toBe(false);
            update({ ...row('12', {}), customLogos: {} });
            expect(builtInShown()).toBe(true);
        });

        it.each(['fill:url(#warm)', "fill:url('#warm')", 'fill:url("#warm")'])("leaves the station's own drawing as it was exported: %s", (rule) => {
            const exported = (id: string) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52"><defs>'
                + `<style>.cls-1{${rule.replace('warm', id)}}#${id}{color:#fade00}</style><linearGradient id="${id}"/></defs>`
                + `<rect class="cls-1" style="${rule.replace('warm', id).replaceAll('"', '&quot;')}"/><text>12</text></svg>`;
            const shown = (id: string) => {
                update({ ...row('12', {}), customLogos: { 12: exported(id) } });
                const station = document.querySelector('[data-custom-rating-svg]')!;
                const now = station.querySelector('linearGradient')!.id;
                expect(document.querySelectorAll(`#${now}`)).toHaveLength(1);
                expect(station.querySelector('style')!.textContent).toBe(`.cls-1{${rule.replace('warm', now)}}#${now}{color:#fade00}`);
                expect(station.querySelector('rect')!.getAttribute('style')).toBe(rule.replace('warm', now));
                update({ ...row('12', {}), customLogos: {} });
                return now;
            };
            expect(shown('warm')).toBe('warm');
            expect(shown('badge-stencil-mask')).not.toBe('badge-stencil-mask');
        });

        it('shows a badge whatever marks a drawing was copied with', () => {
            const copied = drawnFor('16').replace('<svg ', '<svg data-custom-rating-svg="" data-preset-asset="a1" ');
            update(row('12', { assets: { badgeSvg: copied } }));
            expect((drawn() as SVGElement).style.display).not.toBe('none');
            expect(drawn()!.textContent).toContain('12');
        });

        it('shows one badge: that of the station for the rating, else that of the preset, else the built-in', () => {
            const customLogos = { 12: drawnFor('12') };
            const shown = () => [...document.querySelectorAll('#rating-badge-container > svg')]
                .filter((svg) => (svg as SVGElement).style.display !== 'none')
                .map((svg) => (svg.hasAttribute('data-custom-rating-svg') ? 'station' : svg.hasAttribute('data-preset-asset') ? 'preset' : 'built-in'));
            const withArt = { assets: { badgeSvg: drawnFor('16') } };
            const steps: Array<[string, object, string]> = [
                ['12', {}, 'station'], ['12', {}, 'station'], ['12', withArt, 'station'], ['16', withArt, 'preset'],
                ['16', withArt, 'preset'], ['12', withArt, 'station'], ['12', {}, 'station'], ['16', {}, 'built-in'], ['16', withArt, 'preset'], ['16', {}, 'built-in'],
            ];
            for (const [rating, styling, want] of steps) {
                update({ ...row(rating, styling), customLogos });
                expect(shown(), `${rating} ${want}`).toEqual([want]);
            }
            update({ ...row('16', {}), customLogos: {} });
        });

        it('does not keep the badge of the row before when the artwork of this one is refused', () => {
            const customLogos = { 12: drawnFor('12'), 16: '<svg><not closed' };
            update({ rating: '12', customLogos });
            expect(document.querySelector('[data-custom-rating-svg]')).not.toBeNull();
            update({ rating: '16', customLogos });
            expect(document.querySelector('[data-custom-rating-svg]')).toBeNull();
            expect(builtInShown()).toBe(true);
            update({ rating: '16', customLogos: {} });
        });
    });

    it('keeps the on-air console silent', () => {
        // recordAction re-rendered a display:none card on every update.
        const list = document.getElementById('console-action-list');
        expect(list ? list.children.length : 0).toBe(0);
    });
});

// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { buildAdvisoryCgData, NO_ADVISORY_SVGS, splitGraphicsData } from '../advisoryPayload';

/**
 * Who draws the logo, and what an update repeats. The pages run here with the
 * real GSAP, whose clock the test moves; how it looks is measured in a browser
 * by tests/graphics.
 */
const templates = path.resolve(__dirname, '../../../public/templates/playout');
const read = (file: string) => fs.readFileSync(path.join(templates, file), 'utf-8');
const preset = JSON.parse(read('advisory_default_preset.json'));

interface Page {
    update(data: unknown): void;
    play(): void;
    stop(): void;
    /** Moves the clock of the page on by so many seconds. */
    pass(seconds: number): void;
    builds(): number;
}

function open(file: string, { engine = false, deployed = null as object | null } = {}): Page {
    const w = window as any;
    delete w.caspar;
    if (engine) w.caspar = {};
    const source = deployed ? read(file).replace(/^ {4}let BAKED_DEFAULT_PRESET = [^\r\n]*/m, () => `    let BAKED_DEFAULT_PRESET = ${JSON.stringify(deployed)};`) : read(file);
    // The scripts are taken out here and run below, once the page is in place.
    const html = new DOMParser().parseFromString(source, 'text/html');
    const scripts = [...html.querySelectorAll('script')];
    scripts.forEach((script) => script.remove());
    document.documentElement.className = '';
    document.documentElement.innerHTML = html.documentElement.innerHTML;
    w.gsap = undefined;
    // eslint-disable-next-line no-new-func -- the vendored library, as the page loads it
    new Function('module', 'exports', 'define', read('vendor/gsap.min.js')).call(w);
    const gsap = w.gsap;
    gsap.ticker.lagSmoothing(0);
    gsap.ticker.remove(gsap.updateRoot);
    w.__cgDebug = { updates: 0, timelineBuilds: 0, subtitleRenders: 0 };
    const start: Array<() => void> = [];
    const listen = w.addEventListener;
    w.addEventListener = (name: string, run: () => void) => { if (name === 'DOMContentLoaded') start.push(run); };
    try {
        for (const script of scripts.filter((one) => !one.hasAttribute('src'))) {
            // eslint-disable-next-line no-new-func -- evaluating the template under test
            new Function(script.textContent ?? '').call(w);
        }
    } finally {
        w.addEventListener = listen;
    }
    start.forEach((run) => run());
    let now = gsap.globalTimeline.time();
    return {
        update: (data) => w.update(typeof data === 'string' ? data : JSON.stringify(data)),
        play: () => w.play(),
        stop: () => w.stop(),
        pass: (seconds) => { now += seconds; gsap.updateRoot(now + gsap.globalTimeline.startTime()); },
        builds: () => w.__cgDebug.timelineBuilds,
    };
}

const el = (id: string) => document.getElementById(id)!;
const waits = () => document.documentElement.classList.contains('waiting');
const tag = () => (el('station-subtitle-tag').classList.contains('visible') ? el('station-subtitle-label').textContent : '');
const payload = (more: Record<string, unknown> = {}, styling: Record<string, unknown> = {}) => ({
    ...buildAdvisoryCgData({ type: 'media', complianceRating: '16', complianceText: '', content_type: 'movie' } as any, { cgAdvisoryConfig: { ...preset, ...styling } }, NO_ADVISORY_SVGS),
    ...more,
});

describe('who draws the logo', () => {
    it('is advisory.html, as Aether 3.x expects, when the payload does not say otherwise', () => {
        for (const more of [{}, { logo_layer: null }, { logo_layer: 32 }, { show_station_logo: false }]) {
            const page = open('advisory.html');
            page.update(payload(more));
            page.pass(3);
            expect(el('station-logo-stage').style.display, JSON.stringify(more)).toBe('flex');
            expect(tag()).toBe('MOVIE TIME');
        }
    });

    it('is not advisory.html when the payload says that layer 30 has it: no logo and no work for the tag', () => {
        const page = open('advisory.html');
        const before = (window as any).__cgDebug.subtitleRenders;
        page.update(payload({ logo_layer: 30 }));
        page.pass(3);
        expect(el('station-logo-stage').style.display).toBe('none');
        expect(tag()).toBe('');
        expect((window as any).__cgDebug.subtitleRenders).toBe(before);
        expect(el('advisory-stage').style.display).toBe('flex');
        expect(el('stencil-text').textContent).toBe('16');
        // Neither does a row without a rating, nor play().
        page.update(payload({ logo_layer: 30, rating: 'none' }));
        page.play();
        expect(el('station-logo-stage').style.display).toBe('none');
        expect(el('advisory-stage').style.display).toBe('none');
    });

    it('is the station\'s own drawing only while the payload has one', () => {
        for (const file of ['logo.html', 'advisory.html']) {
            const page = open(file);
            const seen = () => Array.from(el('station-logo-container').children).filter((logo) => (logo as HTMLElement).style.display !== 'none');
            const own = (colour: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><rect id="sitia-logo-chassis" width="9" height="9" fill="${colour}"/></svg>`;
            page.update(payload());
            expect(seen().map((logo) => logo.id)).toEqual(['station-logo-svg']);
            page.update(payload({ customLogoSvg: own('red') }));
            const drawn = seen();
            expect(drawn).toHaveLength(1);
            expect(drawn[0]!.innerHTML).toContain('red');
            // The same again is left alone; another one takes its place; one that is no SVG does not.
            page.update(payload({ customLogoSvg: own('red') }));
            expect(seen()[0]).toBe(drawn[0]);
            page.update(payload({ customLogoSvg: own('blue') }));
            page.update(payload({ customLogoSvg: '<p>' }));
            page.update(payload({ customLogoImage: 'assets/../x.png' }));
            expect(seen()).toHaveLength(1);
            expect(seen()[0]!.innerHTML).toContain('blue');
            // Gone from the settings: the preset's logo, as the preset is by now.
            page.update(payload({}, { logoShape: 'circle' }));
            expect(seen().map((logo) => logo.id)).toEqual(['station-logo-svg']);
            expect(el('sitia-logo-chassis').localName).toBe('circle');
            expect(el('station-logo-container').children).toHaveLength(1);
        }
    });

    it('changes alone when only the logo was chosen: no badge, no text and no tag begins again', () => {
        const own = (colour: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><rect fill="${colour}"/></svg>`;
        for (const file of ['logo.html', 'advisory.html']) {
            const page = open(file);
            const shown = () => el('station-logo-container').lastElementChild!.innerHTML;
            page.update(payload({ customLogoSvg: own('red') }));
            page.play();
            page.pass(5);
            const { builds, renders } = { builds: page.builds(), renders: (window as any).__cgDebug.subtitleRenders };
            // The row may have changed meanwhile, so nothing else of it is read.
            page.update(payload({ customLogoSvg: own('blue'), logo_only: true, rating: '18', show_tag: 'news', content_type: 'news' }, { logoSize: 300 }));
            expect(shown()).toContain('blue');
            expect(page.builds()).toBe(builds);
            expect((window as any).__cgDebug.subtitleRenders).toBe(renders);
            expect(tag()).toBe('MOVIE TIME');
            if (file === 'advisory.html') expect(el('stencil-text').textContent).toBe('16');
        }
        // A page that has shown nothing yet takes the whole row.
        const page = open('advisory.html', { engine: true });
        page.update(payload({ customLogoSvg: own('blue'), logo_only: true }));
        expect(waits()).toBe(false);
        expect(el('stencil-text').textContent).toBe('16');
    });

    it('is the one that is there when the payload says that the file cannot be read now', () => {
        const own = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><rect fill="red"/></svg>';
        for (const file of ['logo.html', 'advisory.html']) {
            const page = open(file);
            const count = () => el('station-logo-container').querySelectorAll('[data-station-logo]').length;
            // Nothing to keep: the logo of the preset, never none.
            page.update(payload({ customLogoKeep: true }));
            expect(count()).toBe(0);
            expect(el('station-logo-svg').style.display).toBe('');
            page.update(payload({ customLogoSvg: own }));
            page.update(payload({ customLogoKeep: true }));
            expect(count()).toBe(1);
            page.update(payload());
            expect(count()).toBe(0);
        }
    });

    it('leaves nothing at all on layer 32 while the channel is idle, and the next row brings its badge', () => {
        const idle = {
            ...buildAdvisoryCgData({ complianceRating: 'none', complianceText: '__LOGO_ONLY__', complianceDescriptors: [] } as any, { cgAdvisoryConfig: preset }, NO_ADVISORY_SVGS),
            logo_layer: 30,
        };
        // After a clear of the inspector the item keeps its tag, ΤΠ among them.
        for (const more of [{}, { tp: true, show_tag: 'telemarketing', content_type: 'movie' }]) {
            const page = open('advisory.html', { engine: true });
            page.update({ ...idle, ...more });
            page.play();
            for (const seconds of [0, 0.5, 3, 40]) {
                page.pass(seconds);
                expect(el('advisory-stage').style.display, JSON.stringify(more)).toBe('none');
                expect(el('station-logo-stage').style.display).toBe('none');
            }
            page.update(payload({ logo_layer: 30, row: 'a' }));
            page.pass(3);
            expect(el('advisory-stage').style.display).toBe('flex');
            expect(el('stencil-text').textContent).toBe('16');
        }
    });

    it('is decided by every payload', () => {
        const page = open('advisory.html');
        page.update(payload());
        page.pass(3);
        page.update(payload({ logo_layer: 30 }));
        expect(el('station-logo-stage').style.display).toBe('none');
        expect(tag()).toBe('');
        page.update(payload());
        page.pass(3);
        expect(el('station-logo-stage').style.display).toBe('flex');
        expect(tag()).toBe('MOVIE TIME');
    });

    it('is logo.html, which has no badge at all', () => {
        const page = open('logo.html');
        page.update(payload());
        page.pass(3);
        expect(document.getElementById('advisory-stage')).toBeNull();
        expect(el('station-logo-stage').style.display).toBe('flex');
        expect(tag()).toBe('MOVIE TIME');
    });

    it('hides the logo and the tag on logo.html when the payload asks for it', () => {
        const page = open('logo.html');
        page.update(payload({ show_station_logo: false }));
        expect(el('station-logo-stage').style.display).toBe('none');
        page.update(payload());
        expect(el('station-logo-stage').style.display).toBe('flex');
    });

    it('fades the logo out in 0.4 s at stop(), and brings it back whole', () => {
        const page = open('logo.html');
        page.update(payload());
        page.pass(1);
        page.stop();
        page.pass(0.2);
        const half = Number(el('station-logo-stage').style.opacity);
        expect(half).toBeGreaterThan(0);
        expect(half).toBeLessThan(1);
        page.pass(0.25);
        expect(Number(el('station-logo-stage').style.opacity)).toBe(0);
        page.stop();
        page.pass(0.1);
        page.update(payload());
        page.pass(1);
        expect(Number(el('station-logo-stage').style.opacity)).toBe(1);
    });
});

describe.each(['advisory.html', 'logo.html'])('the first paint of %s', (file) => {
    const isLogoPage = file === 'logo.html';
    const badge = () => !isLogoPage && el('advisory-stage').style.display !== 'none';

    it('comes with the data that Aether really sends to it, at once', () => {
        const page = open(file, { engine: true });
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><rect id="ours" width="9" height="9"/></svg>';
        const { logo, badge } = splitGraphicsData(payload({ customLogoSvg: svg }) as any);
        page.update(isLogoPage ? logo : badge);
        page.play();
        expect(waits()).toBe(false);
        page.pass(3);
        expect(el('station-logo-stage').style.display).toBe(isLogoPage ? 'flex' : 'none');
        expect(tag()).toBe(isLogoPage ? 'MOVIE TIME' : '');
        expect(!!el('station-logo-container').querySelector('[id$="ours"]')).toBe(isLogoPage);
        if (!isLogoPage) expect(el('stencil-text').textContent).toBe('16');
    });

    it('waits in the engine for the data of the row, however long it takes', () => {
        const page = open(file, { engine: true });
        page.pass(60);
        expect(waits()).toBe(true);
        page.update(payload({ rating: '12' }));
        expect(waits()).toBe(false);
        page.pass(3);
        if (!isLogoPage) expect(el('stencil-text').textContent).toBe('12');
        // The limit of a page without data is over with the first data.
        page.play();
        page.pass(5);
        expect(tag()).toBe('MOVIE TIME');
        expect(badge()).toBe(!isLogoPage);
    });

    it.each([
        ['no data at all', []],
        ['broken data', ['{not json']],
        ['empty data', ['']],
        ['data without a rating', ['{"show_station_logo":true}']],
        ['broken data, twice', ['{', '{']],
    ])('without data: the logo of the last deploy after 1 s, and never a rating that nobody sent (%s)', (_name, updates) => {
        const page = open(file, { engine: true });
        updates.forEach((data) => page.update(data));
        page.play();
        page.pass(0.9);
        expect(waits()).toBe(true);
        page.pass(0.2);
        expect(waits()).toBe(false);
        for (const seconds of [0, 1, 5, 40]) {
            page.pass(seconds);
            expect(el('station-logo-stage').style.display).toBe('flex');
            expect(badge()).toBe(false);
            expect(tag()).toBe('');
        }
        // The next row is shown as ever.
        page.update(payload());
        page.pass(3);
        expect(tag()).toBe('MOVIE TIME');
        expect(badge()).toBe(!isLogoPage);
    });

    it('without data: also a logo that is a picture, as the last deploy left it', () => {
        const picture = `assets/${'a'.repeat(64)}.png`;
        const page = open(file, { engine: true, deployed: { ...preset, customLogoImage: picture } });
        const asked: any[] = [];
        const update = (window as any).update;
        (window as any).update = (data: unknown) => { asked.push(data); update(data); };
        page.play();
        page.pass(1.1);
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ rating: 'none', customLogoImage: picture });
    });

    it('does not wait for the limit when the data comes after play()', () => {
        const page = open(file, { engine: true });
        page.play();
        page.pass(0.5);
        page.update(payload());
        expect(waits()).toBe(false);
        page.pass(10);
        expect(tag()).toBe('MOVIE TIME');
        expect(badge()).toBe(!isLogoPage);
    });

    it('comes at once in a browser', () => {
        open(file);
        expect(waits()).toBe(false);
    });

    it('keeps what is on air when a later update cannot be read', () => {
        const page = open(file, { engine: true });
        const { logo, badge } = splitGraphicsData(payload() as any);
        page.update(isLogoPage ? logo : badge);
        page.pass(3);
        const before = document.body.innerHTML;
        for (const broken of ['{"rating":"12","logo_layer":30,', '', 'x']) page.update(broken);
        page.pass(0.5);
        expect(document.body.innerHTML).toBe(before);
    });

    it.runIf(!isLogoPage)('brings no second logo when broken data says that layer 30 has it', () => {
        for (const data of ['{"rating":"16","logo_layer":30,', '{"logo_layer": 30}']) {
            const page = open(file, { engine: true });
            page.update(data);
            page.play();
            page.pass(5);
            expect(el('station-logo-stage').style.display).toBe('none');
            expect(badge()).toBe(false);
        }
    });
});

describe('play() after update()', () => {
    const opacity = () => Number(el('advisory-stage').style.opacity);

    it('does not begin the entrance of the badge again: CG ADD sends both', () => {
        const page = open('advisory.html', { engine: true });
        page.update(payload());
        page.pass(0.06);
        const before = opacity();
        expect(before).toBeGreaterThan(0);
        expect(before).toBeLessThan(1);
        page.play();
        page.pass(0.01);
        expect(opacity()).toBeGreaterThan(before);
    });

    it('shows the row again when it comes by itself', () => {
        const page = open('advisory.html', { engine: true });
        page.update(payload());
        page.play();
        page.pass(0.06);
        const early = opacity();
        page.pass(3);
        expect(opacity()).toBe(1);
        page.play();
        page.pass(0.06);
        expect(opacity()).toBeCloseTo(early, 1);
    });
});

describe('the first row of a flipped look', () => {
    it.each([['default', 'flipped'], ['flipped', 'default']])('puts the badge where the second one does: %s, then %s', (before, after) => {
        const page = open('advisory.html');
        const places = () => [el('advisory-stage').className, el('station-logo-stage').className];
        page.update(payload({}, { orientation: before }));
        page.update(payload({}, { orientation: after, anchorPosition: 'top-right' }));
        const first = places();
        page.update(payload({}, { orientation: after, anchorPosition: 'top-right' }));
        expect(first).toEqual(places());
        expect(first[0]).toBe('anchor-top-right canvas-draggable');
    });
});

describe('an update that repeats the one before', () => {
    it.each(['advisory.html', 'logo.html'])('lets the tag finish leaving: %s', (file) => {
        const page = open(file);
        const none = payload({ content_type: 'none', show_tag: 'none' });
        page.update(payload());
        page.pass(3);
        page.update(none);
        page.pass(0.4);
        page.update(none);
        // The whole movement takes 0.55 s.
        page.pass(0.2);
        expect(tag()).toBe('');
        // A tag that comes while the other leaves still comes.
        page.update(payload());
        page.pass(3);
        page.update(none);
        page.pass(0.2);
        page.update(payload({ content_type: 'news', show_tag: 'news' }));
        page.pass(3);
        expect(tag()).not.toBe('');
        expect(tag()).not.toBe('MOVIE TIME');
    });

    it('lets the texts of the same row go on, and only of the same row', () => {
        const page = open('advisory.html');
        const row = payload({ row: 'a:t2', logo_layer: 30 });
        page.update(row);
        expect(page.builds()).toBeGreaterThan(0);
        const builds = (...data: unknown[]) => {
            const before = page.builds();
            data.forEach((d) => page.update(d));
            return page.builds() - before;
        };
        page.pass(5);
        expect(builds(row, row)).toBe(0);
        // The tag is no business of the badge.
        expect(builds({ ...row, show_tag: 'news', content_type: 'news' })).toBe(0);

        // The clock of the texts was not touched: 30 s from the first update.
        page.pass(26.5);
        expect(el('slot-primary').style.opacity).toBe('0');

        // Only the logo is another one, which the settings say on this page too.
        expect(builds({ ...row, styling: { ...preset, customLogoSvgPath: 'C:/a.svg', customLogoImage: 'assets/a.png' } })).toBe(0);
        expect(builds({ ...row, row: 'b' })).toBe(1);
        expect(builds({ ...row, row: 'b', warnings: ['sex'] })).toBe(1);
        expect(builds({ ...row, row: 'b', warnings: ['sex'], styling: { ...preset, badgeSizePx: 60 } })).toBe(1);
        // The button that shows the advisory again sends no row.
        const { row: _row, ...plain } = row;
        expect(builds(plain, plain, row)).toBe(3);
        // Nothing runs any more: as ever, it shows again.
        page.pass(600);
        expect(builds(row)).toBe(1);
        page.stop();
        expect(builds(row)).toBe(1);
    });

    it('shows the badge again for a row that follows a stop()', () => {
        const page = open('advisory.html');
        const row = payload({ row: 'a' });
        page.update(row);
        page.pass(2);
        page.stop();
        page.pass(1);
        page.update(row);
        page.pass(2);
        expect(Number(el('advisory-stage').style.opacity)).toBe(1);
    });
});

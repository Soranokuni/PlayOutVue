// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import * as fs from 'fs';
import * as path from 'path';
import { inlineScripts, markupOnly } from './advisoryMarkup';

/**
 * The pages that come out of templates-src/advisory: advisory.html and
 * logo.html, which CasparCG loads on layers 32 and 30, and
 * advisory_studio.html, the CG Studio. They share their
 * parts, so moving a function to the wrong side breaks one of them only when
 * it is called: on air, that is at the moment of a row. These tests read the
 * finished pages and find it here.
 */

const root = path.resolve(__dirname, '../../..');
const page = (file: string) => fs.readFileSync(path.join(root, 'public/templates/playout', file), 'utf-8');
const onAir = page('advisory.html');
const logo = page('logo.html');
const studio = page('advisory_studio.html');
/** The page's own script; the first inline one only decides the mode. */
const scripts = inlineScripts;
const markup = (html: string) => new DOMParser().parseFromString(markupOnly(html), 'text/html');

const BROWSER = [
    'window', 'document', 'console', 'gsap', 'DOMParser', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'Blob', 'URL', 'FileReader',
    'XMLSerializer', 'navigator', 'location', 'localStorage', 'sessionStorage', 'fetch', 'AbortController', 'getComputedStyle',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'event', 'Event',
];

function lint(code: string, rules: Linter.RulesRecord, plugins: Linter.Config['plugins'] = {}, globals: string[] = BROWSER) {
    return new Linter()
        .verify(code, [{
            languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: Object.fromEntries(globals.map((g) => [g, 'readonly'])) },
            linterOptions: { reportUnusedDisableDirectives: 'off' },
            plugins,
            rules,
        }])
        .map((m) => `${m.line}: ${m.message}`);
}

/** What the handlers in the markup call, as code of the same scope. */
const handlers = (html: string) => Array.from(markup(html).querySelectorAll('*'))
    .flatMap((el) => Array.from(el.attributes).filter((a) => a.name.startsWith('on')).map((a) => `(function () { ${a.value} });`))
    .join('\n');

describe('the advisory pages', () => {
    it('say which one they are, which is how a deploy tells them apart', () => {
        const mark = (html: string) => Array.from(markup(html).querySelectorAll('meta[name="aether-template"]'), (m) => m.getAttribute('content'));
        expect(mark(onAir)).toEqual(['advisory-onair']);
        expect(mark(logo)).toEqual(['logo-onair']);
        expect(mark(studio)).toEqual(['advisory-studio']);
        // Rust looks for the exact text, in the first few KB.
        expect(onAir.slice(0, 1000)).toContain('<meta name="aether-template" content="advisory-onair" data-logo-layer="30">');
        expect(logo.slice(0, 1000)).toContain('<meta name="aether-template" content="logo-onair">');
        expect(studio).not.toContain('data-logo-layer');
        expect(studio).toContain('<meta name="aether-template" content="advisory-studio">');
    });

    it('have no name that nothing defines', () => {
        // Only the Studio has a timeline bar; core asks before it calls it.
        for (const html of [onAir, logo]) {
            const calls = html.split('\n').filter((line) => line.includes('renderTimelineBar'));
            expect(calls.length).toBeGreaterThan(0);
            for (const line of calls) expect(line).toMatch(/if \(typeof renderTimelineBar === 'function'\) renderTimelineBar\(\);/);

            for (const code of scripts(html)) expect(lint(code, { 'no-undef': 'error' }, undefined, [...BROWSER, 'renderTimelineBar'])).toEqual([]);
        }
        const [mode, main] = scripts(studio);
        expect(lint(mode!, { 'no-undef': 'error' })).toEqual([]);
        const called = handlers(studio);
        expect(called.split('\n').length).toBeGreaterThan(50);
        expect(lint(`${main}\n${called}`, { 'no-undef': 'error' })).toEqual([]);
        expect(lint('nobodyDefinesThis();', { 'no-undef': 'error' })).toHaveLength(1);
    });
});

/**
 * Reports an element that the code asks for, that the page does not have, and
 * that the code then uses without looking whether it is there.
 */
function unguardedElements(html: string, code: string): string[] {
    const doc = markup(html);
    // Drawn by the code itself, as in `<rect id="sitia-logo-chassis" …>`.
    const drawn = new Set(Array.from(code.matchAll(/\bid="([\w-]+)"/g), (m) => m[1]!));
    const has = (selector: string) => {
        if (/^#[\w-]+$/.test(selector) && drawn.has(selector.slice(1))) return true;
        return !!doc.querySelector(selector);
    };

    const rule = {
        create(context: any) {
            const source = context.sourceCode;
            const mentions = (node: any, name: string) => new RegExp(`(^|[^\\w.$])${name.replace(/[$\\]/g, '\\$&')}(?![\\w$])`).test(source.getText(node));
            const leaves = (node: any): boolean => (node.type === 'BlockStatement' ? node.body.some(leaves) : ['ReturnStatement', 'ThrowStatement', 'ContinueStatement'].includes(node.type));
            /** Whether this use of the variable comes after a look at it. */
            const looked = (use: any, name: string) => {
                for (let node = use, up = use.parent; up; node = up, up = up.parent) {
                    if ((up.type === 'IfStatement' || up.type === 'ConditionalExpression') && up.consequent === node && mentions(up.test, name)) return true;
                    if (up.type === 'LogicalExpression' && up.right === node && mentions(up.left, name)) return true;
                    if (up.type === 'BlockStatement' || up.type === 'Program')
                        for (const earlier of up.body.slice(0, up.body.indexOf(node)))
                            if (earlier.type === 'IfStatement' && leaves(earlier.consequent) && mentions(earlier.test, name)) return true;
                }
                return false;
            };
            return {
                CallExpression(call: any) {
                    const method = call.callee.property?.name;
                    if (source.getText(call.callee.object ?? call) !== 'document' || !['getElementById', 'querySelector'].includes(method)) return;
                    const [arg] = call.arguments;
                    if (arg.type === 'Literal' && has(method === 'querySelector' ? arg.value : `#${arg.value}`)) return;

                    // `const el = cond && document.getElementById(…)` is still that element.
                    let value = call;
                    while (value.parent.type === 'LogicalExpression' && value.parent.right === value) value = value.parent;
                    const parent = value.parent;
                    const report = () => context.report({ node: call, message: source.getText(call) });
                    if (parent.type === 'MemberExpression' && parent.object === value) return parent.optional ? undefined : report();
                    if (parent.type !== 'VariableDeclarator') return;
                    for (const variable of source.scopeManager.getDeclaredVariables(parent))
                        for (const { identifier } of variable.references) {
                            const use = identifier.parent;
                            if (use.type === 'MemberExpression' && use.object === identifier && !use.optional && !looked(identifier, variable.name)) return report();
                        }
                },
            };
        },
    };
    return lint(code, { 'page/elements': 'error' }, { page: { rules: { elements: rule } } } as any);
}

describe('a key of an imported preset', () => {
    it('is written where it says, and never into a prototype', () => {
        const [, main] = scripts(studio);
        const from = main!.indexOf('function writePresetPath(');
        // eslint-disable-next-line no-new-func -- evaluating the template under test
        const write = new Function(`${main!.slice(from, main!.indexOf('\n    }', from) + 6)}; return writePresetPath;`)();
        const preset: any = {};
        write(preset, 'logo.colors.text', '#fff');
        for (const key of ['__proto__.bad', 'constructor.prototype.bad', 'logo.__proto__.bad']) write(preset, key, 1);
        expect(preset).toEqual({ logo: { colors: { text: '#fff' } } });
        expect(({} as any).bad).toBeUndefined();
    });
});

describe.each([
    { name: 'advisory.html', html: onAir, stages: ['station-logo-stage', 'advisory-stage'], limit: 267_000 },
    { name: 'logo.html', html: logo, stages: ['station-logo-stage'], limit: 235_000 },
])('the page CasparCG loads: $name', ({ name, html: onAir, stages, limit }) => {
    const [, main] = scripts(onAir);

    it('has every element its code uses without looking', () => {
        expect(unguardedElements(onAir, main!)).toEqual([]);
        if (name !== 'advisory.html') return;

        // The check itself: each of these is on air a row that is not drawn.
        const bad = [
            "document.getElementById('gone').textContent = '';",
            "const el = document.getElementById('gone'); el.remove();",
            "function f(key) { const el = document.getElementById('gone-' + key); if (key) el.value = ''; }",
            "document.querySelector('#gone').remove();",
        ];
        for (const code of bad) expect(unguardedElements(onAir, code), code).toHaveLength(1);
        const good = [
            "document.getElementById('stencil-text').remove();",
            "const v = document.getElementById('gone')?.value;",
            "const el = document.getElementById('gone'); if (el) el.remove();",
            "function f() { const el = document.getElementById('gone'); if (!el) return; el.remove(); }",
        ];
        for (const code of good) expect(unguardedElements(onAir, code), code).toEqual([]);
    });

    it('has the controls of the Studio with the same limits and the same start, and nothing to press', () => {
        const [air, full] = [markup(onAir), markup(studio)];
        const state = (el: any) => ({
            type: el.type, value: el.value, checked: el.checked, min: el.getAttribute('min'), max: el.getAttribute('max'), step: el.getAttribute('step'),
            options: el.options && Array.from(el.options, (o: any) => o.value),
        });
        const controls = Array.from(air.querySelectorAll('input, select, textarea'));
        expect(controls.length).toBeGreaterThan(50);
        for (const el of controls) {
            expect(state(el), el.id).toEqual(state(full.getElementById(el.id)));
            expect(el.closest('[style="display:none"]'), el.id).not.toBeNull();
        }
        expect(air.querySelectorAll('button, a, [onclick], [oninput], [onchange]')).toHaveLength(0);
        // Every value of a tag that the code composes the name of.
        for (const tag of ['live', 'movie', 'documentary', 'telemarketing', 'show', 'news', 'kids', 'spot', 'promo', 'jingle'])
            for (const id of [`txt-tag-${tag}`, `chk-tag-on-${tag}`]) expect(air.getElementById(id), id).not.toBeNull();
    });

    it('draws the stages of the Studio, from the same source', () => {
        const [air, full] = [markup(onAir), markup(studio)];
        for (const id of stages)
            expect(air.getElementById(id)!.outerHTML).toBe(full.getElementById(id)!.outerHTML);
        expect(Array.from(air.getElementById('broadcast-canvas')!.children, (el) => el.id)).toEqual(stages);
        expect(air.body.children).toHaveLength(3);
    });

    it('hides the show tag icons that were never drawn on air', () => {
        // An id of an icon that is also in the tag list of the Studio pointed at that hidden one.
        const [air, full] = [markup(onAir), markup(studio)];
        const core = path.join(root, 'templates-src/advisory/core');
        const icons = fs.readdirSync(core).map((f) => fs.readFileSync(path.join(core, f), 'utf-8')).join('\n');
        const shared = Array.from(new Set(Array.from(icons.matchAll(/ id="([\w-]+)"/g), (m) => m[1]!))).filter((id) => full.getElementById(id)?.closest('#broadcast-canvas') === null);
        expect(shared.length).toBeGreaterThan(0);
        const [first, second] = Array.from(air.body.children);
        expect(second!.id).toBe('broadcast-canvas');
        expect((first as HTMLElement).style.display).toBe('none');
        expect(Array.from(first!.querySelectorAll('[id]'), (el) => el.id).sort()).toEqual(shared.sort());
    });

    it('carries no editor', () => {
        // It was 478 KB with the Studio in it. CasparCG reads it again at every CG ADD.
        expect(Buffer.byteLength(onAir)).toBeLessThan(limit);

        // What an editor function does on air, if core calls it: nothing (onair/hooks.js).
        const hooks = ['recordAction', 'updateLivePreviewString'];
        const folder = path.join(root, 'templates-src/advisory/studio');
        const names = fs.readdirSync(folder).flatMap((f) =>
            Array.from(fs.readFileSync(path.join(folder, f), 'utf-8').matchAll(/^ {4}(?:async )?(?:function|const|let) (\w+)/gm), (m) => m[1]!));
        expect(names.length).toBeGreaterThan(100);
        const here = names.filter((name) => new RegExp(`^ {4}(?:async )?(?:function|const|let) ${name}\\b`, 'm').test(onAir));
        expect(here.sort()).toEqual(hooks);
        for (const hook of hooks) expect(onAir).toMatch(new RegExp(`^ {4}function ${hook}\\(\\) \\{\\}\\r?$`, 'm'));

        for (const word of ['saveCurrentActivePreset', 'postToBridge', 'initCanvasDraggables', 'validateAiAsset', 'undoState', 'localStorage.', 'sessionStorage.', 'fetch('])
            expect(onAir.includes(word), word).toBe(false);
    });

    it('is on air however it is opened, and sends only someone who asks for the Studio there', () => {
        const [mode] = scripts(onAir);
        const open = (address: string, engine: object = {}) => {
            const { search, hash } = new URL(address, 'http://x/playout/');
            const went: string[] = [];
            const classes = new Set<string>();
            // eslint-disable-next-line no-new-func -- evaluating the template under test
            new Function('window', 'document', mode!)(
                { ...engine, location: { search, hash, replace: (to: string) => went.push(to) } },
                { documentElement: { classList: classes } },
            );
            // Nothing shows in the engine until the first row; a browser shows the page at once.
            expect([...classes]).toEqual(Object.keys(engine).length ? ['on-air', 'waiting'] : ['on-air']);
            return went;
        };
        expect(open('advisory.html')).toEqual([]);
        expect(open('advisory.html?onair=1')).toEqual([]);
        expect(open('advisory.html?studio=1&token=abc')).toEqual(['advisory_studio.html?studio=1&token=abc']);
        expect(open('advisory.html?editor#x')).toEqual(['advisory_studio.html?editor#x']);
        expect(open('advisory.html#Studio=1')).toEqual(['advisory_studio.html#Studio=1']);
        for (const engine of [{ caspar: {} }, { casparcg: {} }]) expect(open('advisory.html?studio=1', engine)).toEqual([]);
    });
});

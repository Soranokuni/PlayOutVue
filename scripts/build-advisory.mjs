#!/usr/bin/env node
/**
 * Builds the CG advisory templates from templates-src/advisory/.
 *
 * CasparCG needs one self-contained HTML file plus vendor/ and fonts/, so the
 * source is a directory and this script concatenates it. Three pages come out of
 * the same parts (TARGETS below), and one of its own from templates-src/overlay/:
 *
 *   advisory.html         what CasparCG loads on layer 32: the graphics and
 *                         nothing else. A twin in src/assets must stay
 *                         byte-identical.
 *   logo.html             what CasparCG loads on layer 30: the station logo and
 *                         the show tag. advisory.html then leaves them out.
 *   advisory_studio.html  the CG Studio, which draws the same graphics in its
 *                         preview.
 *   overlay.html          what CasparCG loads on layers 36 to 38: the graphics
 *                         that an operator takes from the bar.
 *
 *   node scripts/build-advisory.mjs           # write every copy
 *   node scripts/build-advisory.mjs --check   # fail if one is out of date
 *
 * The `let BAKED_DEFAULT_PRESET = {...};` line is generated from
 * advisory_default_preset.json rather than stored, so the sidecar and the
 * baked constant cannot drift. Its exact shape is load-bearing: the Rust
 * studio bridge finds it by that string anchor when it bakes a deployed
 * preset into the template (studio_server.rs, bake_preset_into_template_content).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'templates-src', 'advisory');
const PUBLIC = path.join(ROOT, 'public', 'templates', 'playout');
const ASSETS = path.join(ROOT, 'src', 'assets', 'templates', 'playout');
const PRESET = path.join(PUBLIC, 'advisory_default_preset.json');

/**
 * The lines between `@onair-begin` and `@onair-end` in a Studio file: what the
 * on-air page takes from it, instead of a copy. `block` takes one of several.
 */
const onAirPartOf = (file, block) => ({ file, onAirOnly: true, block });

/**
 * What draws the graphics, in evaluation order. Everything lands in one classic
 * <script> scope, so function declarations hoist but top-level `let`/`const` do
 * not: a part that declares a table has to come before any part that reads it
 * at evaluation time.
 */
const CORE_JS = [
    'core/state.js',
    'core/assets.js',
    'core/theme.js',
    'core/text.js',
    'core/measure.js',
    'core/config.js',
    'core/presetAssets.js',
    'core/schema.js',
    'core/store.js',
    'core/render.js',
    'core/controls.js',
    'core/canvas.js',
    'core/logoStage.js',
    'core/timeline.js',
    'core/caspar.js',
    'core/showTags.js',
    'core/presets.js',
    'core/subtitle.js',
    'core/start.js',
];

const ONAIR_CSS = [
    'css/fonts.css',
    'css/onair-tokens.css',
    'css/onair-foundation.css',
    onAirPartOf('css/studio-chrome.css'),
    'css/onair-stages.css',
    'css/onair-override.css',
    onAirPartOf('css/studio-widgets.css'),
];

/**
 * How a page says which one it is. Rust and a deploy look for the exact text;
 * `data-logo-layer` says that advisory.html knows the payload field `logo_layer`.
 */
const head = (mark, title) => `  <meta name="aether-template" content="${mark}>\r\n  <title>${title}</title>\r\n`;

/**
 * One page each. `css` is in cascade order: reordering changes the look, and a
 * rule that both pages have must keep its place relative to the others.
 */
export const TARGETS = {
    onair: {
        outputs: [path.join(PUBLIC, 'advisory.html'), path.join(ASSETS, 'advisory.html')],
        shell: 'onair/index.html',
        head: head('advisory-onair" data-logo-layer="30"', 'Greek NCRTV Broadcast Advisory (on air)'),
        mode: 'onair/mode.js',
        css: ONAIR_CSS,
        stages: onAirPartOf('index.html'),
        js: [...CORE_JS, 'onair/hooks.js', 'onair/boot.js'],
    },
    logo: {
        outputs: [path.join(PUBLIC, 'logo.html')],
        shell: 'onair/index.html',
        head: head('logo-onair"', 'Station logo and show tag (on air)'),
        mode: 'onair/mode.js',
        css: ONAIR_CSS,
        stages: onAirPartOf('index.html', 0),
        js: [...CORE_JS.map((part) => (part === 'core/timeline.js' ? 'onair/logoTimeline.js' : part)), 'onair/hooks.js', 'onair/boot.js'],
    },
    studio: {
        outputs: [path.join(PUBLIC, 'advisory_studio.html')],
        shell: 'index.html',
        mode: 'mode.js',
        css: [
            'css/fonts.css',
            'css/onair-tokens.css',
            'css/onair-foundation.css',
            'css/studio-chrome.css',
            'css/onair-stages.css',
            'css/studio-console.css',
            'css/onair-override.css',
            'css/studio-widgets.css',
        ],
        js: [
            ...CORE_JS,
            'studio/store.js',
            'studio/aiAssets.js',
            'studio/controls.js',
            'studio/icons.js',
            'studio/rail.js',
            'studio/header.js',
            'studio/canvas.js',
            'studio/select.js',
            'studio/timelineBar.js',
            'studio/ai.js',
            'studio/history.js',
            'studio/boot.js',
            'studio/presets.js',
            'studio/bank.js',
            'studio/tags.js',
            'studio/saveAs.js',
        ],
    },
};

const MARK = /^[ \t]*(?:\/\*|<!--) @onair-(begin|end) (?:\*\/|-->)\r?\n/gm;

/** A source part as it goes into a page, without its markers. */
function read(part) {
    const { file, onAirOnly, block } = typeof part === 'string' ? { file: part } : part;
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    if (!onAirOnly) return text.replace(MARK, '');

    // Between the markers are the odd pieces: outside, begin, inside, end, outside…
    const pieces = text.split(MARK);
    const inside = [];
    for (let i = 1; i < pieces.length; i += 4) {
        if (pieces[i] !== 'begin' || pieces[i + 2] !== 'end') {
            throw new Error(`build-advisory: @onair markers in ${file} do not pair up`);
        }
        inside.push(pieces[i + 1]);
    }
    if (!inside.length) throw new Error(`build-advisory: ${file} has no @onair markers`);
    if (block !== undefined && !inside[block]) throw new Error(`build-advisory: ${file} has no @onair block ${block}`);
    return block === undefined ? inside.join('') : inside[block];
}

/** What decides the value of a control. Its look and its handlers stay behind. */
const CONTROL_ATTRIBUTES = new Set(['id', 'type', 'min', 'max', 'step', 'value', 'checked', 'selected', 'disabled', 'multiple', 'maxlength']);

/**
 * The form controls of the Studio that `js` names, bare. The graphics read
 * their values from them, so the on-air page has them too, hidden.
 */
export function controlsUsedBy(js, markup) {
    const names = new Set(Array.from(js.matchAll(/(['"`])([\w-]+)\1/g), (m) => m[2]));
    // 'txt-tag-' + key, or `btn-logo-shape-${s}`
    const prefixes = Array.from(js.matchAll(/getElementById\(\s*(?:'([\w-]+)'\s*\+|`([\w-]+)\$\{)/g), (m) => m[1] ?? m[2]);
    const out = [];
    for (const [element, id] of markup.matchAll(/<(?:input\b[^>]*?\bid="([^"]+)"[^>]*>|(select|textarea)\b[^>]*>[\s\S]*?<\/\2>)/g)) {
        const own = id ?? /^<[^>]*?\bid="([^"]+)"/.exec(element)?.[1];
        if (!own || !(names.has(own) || prefixes.some((p) => own.startsWith(p)))) continue;
        const bare = element
            .split('<!--').map((piece, i) => (i ? piece.slice(piece.indexOf('-->') + 3) : piece)).join('')
            .replace(/<([a-z]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>/g, (_tag, name, attributes) => {
                const kept = Array.from(attributes.matchAll(/[\w-]+(?:="[^"]*")?/g), (m) => m[0])
                    .filter((a) => CONTROL_ATTRIBUTES.has(a.split('=')[0]));
                return `<${[name, ...kept].join(' ')}>`;
            })
            .replace(/>\s+</g, '><');
        out.push(`    ${bare}\r\n`);
    }
    return out.join('');
}

/**
 * Rebuilds the baked default preset line from the sidecar JSON.
 * Keys are sorted so the output is stable whatever order the file is in.
 */
function bakedPresetLine() {
    const preset = JSON.parse(fs.readFileSync(PRESET, 'utf8'));
    const sorted = Object.fromEntries(Object.keys(preset).sort().map((k) => [k, preset[k]]));
    // Guard the </script> breakout the Rust baker also guards against.
    const json = JSON.stringify(sorted).replace(/<\/script/gi, '<\\/script');
    return `    let BAKED_DEFAULT_PRESET = ${json};`;
}

/** Splices one marker line, asserting it appears exactly once. */
function splice(source, marker, replacement) {
    const parts = source.split(marker);
    if (parts.length !== 2) {
        throw new Error(`build-advisory: marker ${marker.trim()} appears ${parts.length - 1} times, expected 1`);
    }
    return parts[0] + replacement + parts[1];
}

/** Builds one page of TARGETS. */
export function buildAdvisory(name) {
    const target = TARGETS[name];
    const js = target.js.map(read).join('');
    let out = read(target.shell);

    out = splice(out, '    /* @mode.js */\r\n', read(target.mode));
    out = splice(out, '    /* @css */\r\n', target.css.map(read).join(''));
    if (name !== 'studio') {
        out = splice(out, '  <!-- @head -->\r\n', target.head);
        out = splice(out, '    <!-- @stages -->\r\n', read(target.stages));
        out = splice(out, '    <!-- @controls -->\r\n', controlsUsedBy(js, read('index.html')));
    }
    out = splice(out, '    /* @js */\r\n', js);

    // core/presets.js carries a `null` placeholder so the source stays
    // syntactically valid on its own; the real constant is generated here.
    // [^\r\n] rather than `.`: the sources are CRLF and `.` would eat the \r.
    const anchor = /^ {4}let BAKED_DEFAULT_PRESET = [^\r\n]*/m;
    if (!anchor.test(out)) {
        throw new Error('build-advisory: BAKED_DEFAULT_PRESET anchor line not found in the assembled output');
    }
    // A function, so that a `$&` inside the preset is not read as a pattern.
    return out.replace(anchor, () => bakedPresetLine());
}

/** The page of the graphics bar. It shares only the fonts with the others. */
export const OVERLAY = { source: path.join(ROOT, 'templates-src', 'overlay'), output: path.join(PUBLIC, 'overlay.html') };

export function buildOverlay() {
    // The checkout may have either line ending; the page has one.
    const part = (file) => fs.readFileSync(path.join(OVERLAY.source, file), 'utf8').replace(/\r?\n/g, '\r\n');
    // The pictures of the bar import the same file as a module.
    const looks = part('looks.js').replace(/^( *)export /gm, '$1');
    const out = splice(part('index.html'), '    /* @fonts.css */\r\n', read('css/fonts.css'));
    return splice(out, '    /* @js */\r\n', `${looks}\r\n${part('page.js')}`);
}

function main() {
    const check = process.argv.includes('--check');
    let stale = false;

    const pages = Object.keys(TARGETS).map((name) => [buildAdvisory(name), TARGETS[name].outputs]);
    pages.push([buildOverlay(), [OVERLAY.output]]);
    for (const [built, outputs] of pages) {
        for (const target of outputs) {
            const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
            if (current === built) continue;
            stale = true;
            if (check) {
                console.error(`build-advisory: ${path.relative(ROOT, target)} is out of date; run "npm run build:cg"`);
            } else {
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.writeFileSync(target, built);
                console.log(`wrote ${path.relative(ROOT, target)}`);
            }
        }
    }

    if (check && stale) process.exit(1);
    if (!stale) console.log('build-advisory: every copy already up to date');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}

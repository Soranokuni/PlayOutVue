import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { markupOnly } from './advisoryMarkup';

/** The body of a top-level template function, from its declaration to the next one. */
function sliceFunction(content: string, declaration: string): string {
    const start = content.indexOf(declaration);
    if (start < 0) throw new Error(`template no longer declares ${declaration}`);
    const end = content.indexOf('\n    function ', start + declaration.length);
    return content.slice(start, end < 0 ? undefined : end);
}

describe('Broadcast Templates Parity Verification', () => {
    const pages = [['advisory.html'], ['logo.html'], ['advisory_studio.html']];
    const pageContent = (file: string) => fs.readFileSync(path.resolve(__dirname, '../../../public/templates/playout', file), 'utf-8');

    const publicPath = path.resolve(__dirname, '../../../public/templates/playout/advisory.html');
    const assetsPath = path.resolve(__dirname, '../../assets/templates/playout/advisory.html');

    it('ensures public and src/assets copies of advisory.html are byte-identical', () => {
        expect(fs.existsSync(publicPath), `Public template does not exist: ${publicPath}`).toBe(true);
        expect(fs.existsSync(assetsPath), `Assets template does not exist: ${assetsPath}`).toBe(true);

        const publicBuffer = fs.readFileSync(publicPath);
        const assetsBuffer = fs.readFileSync(assetsPath);

        expect(
            publicBuffer.equals(assetsBuffer),
            'public/templates/playout/advisory.html and src/assets/templates/playout/advisory.html must be byte-for-byte identical'
        ).toBe(true);
    });

    it.each(pages)('contains no duplicate IDs in the initial static DOM markup of %s', (file) => {
        const domMarkup = markupOnly(pageContent(file));

        const idMatches = Array.from(domMarkup.matchAll(/\bid=["']([^"']+)["']/g)).map(m => m[1]);
        expect(idMatches.length).toBeGreaterThan(50);
        const seen = new Set<string>();
        const duplicates: string[] = [];

        for (const id of idMatches) {
            if (seen.has(id)) {
                duplicates.push(id);
            }
            seen.add(id);
        }

        expect(duplicates, `Found duplicate DOM IDs in static markup: ${duplicates.join(', ')}`).toEqual([]);
    });

    it.each(pages)('uses semantic sitia-logo-chassis and contains zero references to sitia-squircle-rect: %s', (file) => {
        const content = pageContent(file);
        expect(content).toContain('id="sitia-logo-chassis"');
        expect(content).not.toContain('id="sitia-squircle-rect"');
        expect(content).not.toContain('sitia-squircle-rect');
    });

    it.each(pages)('implements toGreekUpper, escapeHtml, and RFC 2397 compliant SVG URIs: %s', (file) => {
        const content = pageContent(file);
        expect(content).toContain('function toGreekUpper(');
        expect(content).toContain('function escapeHtml(');
        expect(content).toContain('function fitStationSubtitleText(');

        // Verify that bg-movie, which only the Studio has, uses RFC 2397 percent-encoded SVG
        if (file === 'advisory_studio.html') {
            expect(content).toContain('function hydrateDefaultPreset(');
            expect(content).toContain('%3Csvg%20xmlns');
        }
        expect(content).not.toContain("url('data:image/svg+xml;utf8,<svg");
    });

    it.each(pages)('routes both halves of the preset round trip through the schema: %s', (file) => {
        // Audit 2.2's root cause: captureCurrentPresetPackage built the preset
        // from one hand-written property list and applyStylingVariables applied
        // it from a different, shorter one. Both are loops over CONTROL_SCHEMA
        // now, and advisorySchema.test.ts checks the round trip itself; this
        // pins the structure so nobody quietly reintroduces a hand list.
        const content = pageContent(file);

        expect(content).toContain('const CONTROL_SCHEMA = [');
        expect(content).toContain('function stateFromPreset(');
        expect(content).toContain('function renderState(');

        const apply = sliceFunction(content, 'function applyStylingVariables(');
        expect(apply).toContain('stateFromPreset(style)');
        expect(apply).toContain('writeStateToDom()');
        expect(apply).toContain('renderState()');

        // Only the Studio writes presets.
        if (file !== 'advisory_studio.html') return;
        expect(content).toContain('function stateToPreset(');
        const capture = sliceFunction(content, 'function captureCurrentPresetPackage(');
        expect(capture).toContain('readStateFromDom()');
        expect(capture).toContain('return stateToPreset(');
        expect(
            (capture.match(/document\.getElementById\(/g) || []).length,
            'captureCurrentPresetPackage is reading controls by id again instead of using the schema'
        ).toBe(0);
    });

    it.each(pages)('vendors its web fonts instead of reaching for Google Fonts: %s', (file) => {
        // The CasparCG render host has no internet. A Google Fonts <link> meant
        // the studio previewed the real face while transmission fell through to
        // the local fallback stack, so the approved look was not the aired one.
        const content = pageContent(file);
        expect(content).not.toContain('fonts.googleapis.com');
        expect(content).not.toContain('fonts.gstatic.com');
        expect(content).toContain('@font-face');
        expect(content).toContain("src: url('fonts/");

        const fontDir = path.resolve(__dirname, '../../../public/templates/playout/fonts');
        const assetsFontDir = path.resolve(__dirname, '../../assets/templates/playout/fonts');
        expect(fs.existsSync(fontDir), 'vendored fonts directory is missing').toBe(true);

        // Every face the stylesheet points at must actually be on disk, in both
        // copies, or the render host silently falls back again.
        const referenced = Array.from(content.matchAll(/url\('fonts\/([^']+)'\)/g)).map(m => m[1]);
        expect(referenced.length).toBeGreaterThan(0);
        for (const file of new Set(referenced)) {
            expect(fs.existsSync(path.join(fontDir, file)), `missing public/…/fonts/${file}`).toBe(true);
            expect(fs.existsSync(path.join(assetsFontDir, file)), `missing src/assets/…/fonts/${file}`).toBe(true);
        }
    });

    it.each(pages)('has a schema entry for every key the baked default preset carries: %s', (file) => {
        // A preset key with no schema entry is a value the operator can design
        // and the template will silently drop, which is audit 2.2 exactly.
        const content = pageContent(file);
        const baked = /let BAKED_DEFAULT_PRESET = (\{.*?\});/.exec(content);
        expect(baked, 'BAKED_DEFAULT_PRESET anchor line not found').toBeTruthy();
        const preset = JSON.parse(baked![1]) as Record<string, unknown>;

        const schemaBlock = content.slice(
            content.indexOf('const CONTROL_SCHEMA = ['),
            content.indexOf('const SCHEMA_BY_KEY')
        );
        const presetKeys = new Set(
            Array.from(schemaBlock.matchAll(/preset: '([^']+)'/g)).map(m => m[1].split('.')[0])
        );
        for (const m of schemaBlock.matchAll(/legacy: \[([^\]]*)\]/g)) {
            for (const alias of m[1].matchAll(/'([^']+)'/g)) presetKeys.add(alias[1]);
        }

        // Payload and bookkeeping fields, carried through untouched by design.
        const passthrough = new Set([
            'id', 'name', 'rating', 'warnings', 'tp', 'fontFamily',
            'accentStyle', 'stencilStyle', 'badgeBorderRadiusPx',
            'customLogoSvgPath', 'customLogoImage', 'customRatingSvgPaths', 'assets', 'meta',
        ]);

        const orphaned = Object.keys(preset).filter(k => !passthrough.has(k) && !presetKeys.has(k));
        expect(orphaned, `baked preset keys with no schema entry: ${orphaned.join(', ')}`).toEqual([]);
    });

    it.each(pages)('keeps the deferred-render guard that makes one update one build: %s', (file) => {
        // Audit 2.3: a single window.update() fanned out into five to seven
        // buildTimeline() calls and killed the show-tag entry animation.
        const content = pageContent(file);
        expect(content).toContain('function beginDeferredRender(');
        expect(content).toContain('function endDeferredRender(');
        expect(content).toContain('if (!suppressSubtitleRender) renderStationSubtitle(');
        expect(content).toContain('if (deferredRenderDepth > 0) { pendingTimelineBuild = true; return; }');
    });

    it.each(pages)('offers no rating cut-out mode the select cannot represent: %s', (file) => {
        // Audit 2.3.4: ratingCutout: 'stencil' shipped in all seven master
        // presets and was a silent no-op on #sel-rating-cutout.
        const content = pageContent(file);
        expect(content).toContain('function normalizeRatingCutout(');

        const options = Array.from(
            content.matchAll(/<select[^>]*id="sel-rating-cutout"[\s\S]*?<\/select>/g)
        ).flatMap(block => Array.from(block[0].matchAll(/<option value="([^"]+)"/g)).map(m => m[1]));
        expect(options.length).toBeGreaterThan(0);

        const declared = Array.from(content.matchAll(/ratingCutout: '([^']+)'/g)).map(m => m[1]);
        for (const value of new Set(declared)) {
            expect(options, `preset declares ratingCutout '${value}', which the select has no option for`).toContain(value);
        }
    });

    it.each(pages)('ensures all embedded script blocks have zero syntax errors: %s', (file) => {
        const content = pageContent(file);
        const scriptMatches = content.match(/<script[\s\S]*?<\/script>/gi) || [];
        expect(scriptMatches.length).toBeGreaterThan(0);

        for (let i = 0; i < scriptMatches.length; i++) {
            const rawScript = scriptMatches[i];
            const code = rawScript.replace(/^<script.*?>/i, '').replace(/<\/script>$/i, '');
            expect(() => {
                // eslint-disable-next-line no-new-func -- compile-only syntax check of the template's script blocks; never invoked
                new Function(code);
            }, `Syntax error detected in ${file} script block #${i}`).not.toThrow();
        }
    });
});

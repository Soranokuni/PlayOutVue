import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
// @ts-expect-error -- plain .mjs build script, no types
import { buildAdvisory, buildOverlay, OVERLAY, TARGETS } from '../../../scripts/build-advisory.mjs';

/**
 * The advisory pages are generated from templates-src/advisory/ and the
 * committed copies are build output. Editing them by hand works right up until
 * the next build silently reverts it, so this test makes that mistake loud.
 */
type Part = string | { file: string };
const targets = TARGETS as Record<string, { outputs: string[]; shell: string; mode: string; css: Part[]; js: Part[] }>;

describe('CG advisory: build output', () => {
    const srcDir = path.resolve(__dirname, '../../../templates-src/advisory');

    it('writes the pages under the names that Rust and CasparCG use', () => {
        const names = Object.values(targets).flatMap((t) => t.outputs.map((o) => path.relative(path.resolve(__dirname, '../../..'), o).replaceAll('\\', '/')));
        expect(names.sort()).toEqual([
            'public/templates/playout/advisory.html',
            'public/templates/playout/advisory_studio.html',
            'public/templates/playout/logo.html',
            'src/assets/templates/playout/advisory.html',
        ]);
    });

    it.each(Object.keys(targets))('regenerates every committed copy byte-for-byte: %s', (name) => {
        const built: string = buildAdvisory(name);
        for (const target of targets[name]!.outputs) {
            const current = fs.readFileSync(target, 'utf-8');
            expect(
                current === built,
                `${path.relative(path.resolve(__dirname, '../../..'), target)} differs from the build output. ` +
                    'Edit templates-src/advisory/ and run "npm run build:cg" instead of editing the generated file.'
            ).toBe(true);
        }
    });

    it.each(Object.keys(targets))('keeps the string anchor the Rust preset baker searches for: %s', (name) => {
        // studio_server.rs::bake_preset_into_template_content rewrites this exact
        // line shape. Changing the declaration breaks Save & Deploy silently.
        const built: string = buildAdvisory(name);
        const matches = built.match(/^ {4}let BAKED_DEFAULT_PRESET = \{.*\};$/gm);
        expect(matches, 'BAKED_DEFAULT_PRESET anchor line missing or reshaped').toHaveLength(1);
        // The baker drops everything up to the next declaration, and measure.ps1 reads the pair.
        expect(built).toMatch(/^ {4}let BAKED_DEFAULT_PRESET = \{.*\};\s*const MASTER_STANDARD_PRESETS = \{/m);
    });

    it.each(Object.keys(targets))('generates the baked preset from the sidecar, so the two cannot drift: %s', (name) => {
        const built: string = buildAdvisory(name);
        const baked = JSON.parse(/let BAKED_DEFAULT_PRESET = (\{.*?\});/.exec(built)![1]);
        const sidecar = JSON.parse(
            fs.readFileSync(
                path.resolve(__dirname, '../../../public/templates/playout/advisory_default_preset.json'),
                'utf-8'
            )
        );
        expect(baked).toEqual(sidecar);
    });

    it('writes the page of the graphics bar, which shares only the fonts', () => {
        const built: string = buildOverlay();
        expect(path.basename(OVERLAY.output)).toBe('overlay.html');
        expect(fs.readFileSync(OVERLAY.output, 'utf-8') === built, 'overlay.html is out of date; run "npm run build:cg"').toBe(true);
        // Rust looks for this text in the first few KB of the file that the engine has.
        expect(built.slice(0, 1000)).toContain('<meta name="aether-template" content="overlay-onair">');
        expect(built).not.toMatch(/@fonts\.css|@js|^\s*(?:export|import) |[^\r]\n|innerHTML|https?:/m);
        // It loads once for every take: it stays small, and brings nothing but GSAP and the fonts.
        expect(built.length).toBeLessThan(20_000);
        expect(Array.from(built.matchAll(/src="([^"]+)"/g), (m) => m[1])).toEqual(['vendor/gsap.min.js']);
        const faces = Array.from(built.matchAll(/url\('([^']+)'\)/g), (m) => m[1]!);
        expect(faces.length).toBeGreaterThan(3);
        for (const face of faces) expect(fs.existsSync(path.join(path.dirname(OVERLAY.output), face)), face).toBe(true);
    });

    it('sources every part the build concatenates', () => {
        const parts = [...new Set(Object.values(targets).flatMap((t) => [t.shell, t.mode, ...t.css, ...t.js].map((p) => (typeof p === 'string' ? p : p.file))))];
        expect(parts.length).toBeGreaterThan(10);
        for (const part of parts) {
            expect(fs.existsSync(path.join(srcDir, part)), `missing source part ${part}`).toBe(true);
        }

        // And nothing in the source tree is orphaned: a part that exists but is
        // never concatenated is dead code that looks live.
        const onDisk: string[] = [];
        for (const f of fs.readdirSync(srcDir, { recursive: true }) as string[]) {
            if (/\.(?:js|css|html)$/.test(f)) onDisk.push(f.replaceAll('\\', '/'));
        }
        expect(onDisk.sort()).toEqual([...parts].sort());
    });
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { inlineScripts } from './advisoryMarkup';

/** The copy of the Studio's presets in Aether's graphics bank (studio/bank.js). */

interface Studio {
    importPresetsToBank: () => Promise<void>;
    savePresetToBank: (preset: unknown) => Promise<void>;
}
type Answer = (url: string, body: { presets: unknown[] }) => { status?: number; body?: unknown };

const FLAG = 'PLAYOUT_PRESETS_IN_BANK';
const page = fs.readFileSync(path.resolve(__dirname, '../../../public/templates/playout/advisory_studio.html'), 'utf-8');
const script = inlineScripts(page).find((code) => code.includes('function importPresetsToBank'))!;

function loadStudio(): Studio {
    // eslint-disable-next-line no-new-func -- evaluating the template under test
    return new Function(script + '\n;return { importPresetsToBank, savePresetToBank };').call(globalThis) as Studio;
}

/** What the server does: each preset read back, with its keys in order. */
const asStored: Answer = (_url, body) => ({
    body: {
        success: true,
        stored: body.presets.map((preset) => ({
            preset: Object.fromEntries(Object.entries(preset as object).sort(([a], [b]) => (a < b ? -1 : 1))),
        })),
    },
});

let sent: Array<{ url: string; body: { presets: unknown[] }; authorization: string }>;
function serve(answer: Answer) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string; headers: Record<string, string> }) => {
        const body = JSON.parse(init.body);
        sent.push({ url: url.replace(/^.*?(?=\/api)/, ''), body, authorization: init.headers.Authorization });
        const { status = 200, body: reply = {} } = answer(url, body);
        return { ok: status === 200, status, json: async () => reply };
    }));
}

const mine = { name: 'Mine', id: 'preset_1', logoSize: 88.5, assets: { a: '<svg></svg></script>' } };
const live = { id: 'live', name: 'Live', hold: 30 };

describe('CG Studio: presets in the graphics bank', () => {
    let studio: Studio;
    let before: string;
    const stored = () => JSON.stringify(Object.keys(localStorage).filter((k) => k !== FLAG).sort().map((k) => [k, localStorage.getItem(k)]));

    beforeEach(() => {
        sent = [];
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        localStorage.clear();
        sessionStorage.setItem('PLAYOUT_STUDIO_BRIDGE_TOKEN', 'token-1');
        localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify([mine, null, 'x']));
        localStorage.setItem('PLAYOUT_STANDARD_PRESET_live', JSON.stringify(live));
        localStorage.setItem('PLAYOUT_STANDARD_PRESET_news', '{ half');
        localStorage.setItem('PLAYOUT_DEFAULT_PRESET_PACKAGE', JSON.stringify({ id: 'default' }));
        localStorage.setItem('settings', '{"aiApiKey":"secret"}');
        before = stored();
        studio = loadStudio();
    });
    afterEach(() => {
        expect(stored(), 'the presets of the browser stay as they were').toBe(before);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        sessionStorage.clear();
        localStorage.clear();
    });

    it('sends every preset at every opening, so that a bank that was lost fills again, and marks it done', async () => {
        serve(asStored);
        await studio.importPresetsToBank();
        const all = { url: '/api/bank/import-presets', authorization: 'Bearer token-1', body: { presets: [mine, live, { id: 'default' }] } };
        expect(sent).toEqual([all]);
        await studio.importPresetsToBank();
        expect(sent).toEqual([all, all]);
        expect(Date.parse(localStorage.getItem(FLAG)!)).toBeGreaterThan(0);
    });

    const failures: Array<[string, Answer]> = [
        ['another value', (url, body) => {
            const answer = asStored(url, body).body as { stored: Array<{ preset: Record<string, unknown> }> };
            answer.stored[0].preset.logoSize = 89;
            return { body: answer };
        }],
        ['a preset that was refused', (url, body) => {
            const answer = asStored(url, body).body as { stored: unknown[] };
            answer.stored[1] = { preset: null, error: 'too large' };
            return { body: answer };
        }],
        ['fewer than were sent', () => ({ body: { success: true, stored: [] } })],
        ['an answer without them', () => ({ body: { success: true } })],
        ['a bank that cannot be used', () => ({ status: 500 })],
        ['an Aether that does not know the route', () => ({ status: 404 })],
    ];
    it.each(failures)('is not done after %s, and tries again', async (_what, answer) => {
        serve(answer);
        await studio.importPresetsToBank();
        expect(localStorage.getItem(FLAG)).toBeNull();
        serve(asStored);
        await studio.importPresetsToBank();
        expect(localStorage.getItem(FLAG)).not.toBeNull();
    });

    it('splits what is too much for one request', async () => {
        const large = [1, 2, 3].map((n) => ({ id: `preset_${n}`, svg: 'x'.repeat(450_000) }));
        localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify(large));
        before = stored();
        serve(asStored);
        await studio.importPresetsToBank();
        expect(sent.map((request) => request.body.presets.length)).toEqual([2, 3]);
        expect(localStorage.getItem(FLAG)).not.toBeNull();
    });

    it('leaves out only the preset that the server cannot read', async () => {
        const bad = { id: 'preset_2', name: '\ud800' };
        localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify([mine, bad]));
        before = stored();
        const kept: unknown[] = [];
        serve((url, body) => {
            if (JSON.stringify(body).includes('\\ud800')) return { status: 400 };
            kept.push(...body.presets);
            return asStored(url, body);
        });
        await studio.importPresetsToBank();
        expect(kept).toEqual([mine, live, { id: 'default' }]);
        expect(localStorage.getItem(FLAG)).toBeNull();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1 of 4 presets'));
    });

    it('asks once when the bank itself cannot be used', async () => {
        serve(() => ({ status: 500 }));
        await studio.importPresetsToBank();
        expect(sent.every((request) => request.body.presets.length === 3)).toBe(true);
    });

    it('sends no more presets at once than the server takes', async () => {
        const looks = fs.readFileSync(path.resolve(__dirname, '../../../src-tauri/src/graphics/looks.rs'), 'utf-8');
        const most = Number(/const MAX_PRESETS: usize = (\d+);/.exec(looks)![1]);
        localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify(Array.from({ length: most + 1 }, (_, n) => ({ id: `preset_${n}` }))));
        before = stored();
        serve(asStored);
        await studio.importPresetsToBank();
        expect(sent.map((request) => request.body.presets.length)).toEqual([most, 3]);
        expect(localStorage.getItem(FLAG)).not.toBeNull();
    });

    it('asks nothing without a token or without presets', async () => {
        serve(asStored);
        sessionStorage.clear();
        await studio.importPresetsToBank();
        sessionStorage.setItem('PLAYOUT_STUDIO_BRIDGE_TOKEN', 'token-1');
        localStorage.clear();
        before = stored();
        await studio.importPresetsToBank();
        expect(sent).toEqual([]);
        expect(localStorage.getItem(FLAG)).toBeNull();
    });

    it('sends a preset that is saved, and copies all again after one that failed', async () => {
        localStorage.setItem(FLAG, 'then');
        serve(() => ({ body: { success: true } }));
        await studio.savePresetToBank(mine);
        expect(sent[0]).toMatchObject({ url: '/api/bank/save-preset', body: mine });
        expect(localStorage.getItem(FLAG)).toBe('then');

        serve(() => ({ status: 500 }));
        await studio.savePresetToBank(mine);
        expect(localStorage.getItem(FLAG)).toBeNull();
    });

    it('is called when the Studio opens and by both ways to save', () => {
        const source = (file: string) => fs.readFileSync(path.resolve(__dirname, '../../../templates-src/advisory/studio', file), 'utf-8');
        expect(source('boot.js')).toMatch(/^\s*importPresetsToBank\(\);/m);
        expect(source('saveAs.js')).toMatch(/^\s*savePresetToBank\(pkg\);/m);
        expect(source('presets.js')).toContain("if (pkg.id !== 'default') savePresetToBank(pkg);");
    });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Fork mode end to end against a fake engine: the take recipe, the refill
 * behind the on-air item, natural cuts reported as `onair` events, rundown
 * edits (diff, CLEAR AFTER, 409), the take fence and the asset release.
 */
interface FakeEngine {
    foreground: string;
    /** Ticks into the foreground clip (50 per second on 1080i50). */
    foregroundFrame: number;
    waiting: string[];
    log: string[];
    /** Runs once before the next mutating fork command (a cut during an edit). */
    beforeNext: (() => void) | null;
}

const engine: FakeEngine = { foreground: '', foregroundFrame: 0, waiting: [], log: [], beforeNext: null };
/** AE-4: how the fake engine answers `FALLBACK LIST` (404 = empty folder). */
let fillerListCode = 202;
/** F-e: the engine refuses `FALLBACK <clip>` (the clip is missing). */
let fallbackClipRefused = false;

function fakeInvoke(cmd: string, args: any = {}): unknown {
    const mutate = () => {
        const hook = engine.beforeNext;
        engine.beforeNext = null;
        hook?.();
    };
    switch (cmd) {
        case 'caspar_fork_fallback_list':
            engine.log.push(`FALLBACK LIST ${args.folder}${args.shuffle ? ' SHUFFLE' : ''} TAG ${args.tag} STALL ${args.stall}`);
            return { code: fillerListCode, body: fillerListCode === 404 ? '404 FALLBACK LIST EMPTY' : '202 FALLBACK OK' };
        case 'caspar_fork_fallback':
            engine.log.push(`FALLBACK ${args.clip ?? 'CLEAR'}`);
            if (fallbackClipRefused && args.clip) throw new Error('404 FALLBACK FAILED');
            return { code: 202, body: '202 FALLBACK OK' };
        case 'caspar_fork_probe':
            return {
                channel: 1, layer: 10, instance: 1, frame: 0, eventSeq: 0,
                foreground: engine.foreground
                    ? { tag: engine.foreground, producer: 'ffmpeg', frame: engine.foregroundFrame, frames: 500, paused: false, starting: false }
                    : null,
                waiting: engine.waiting.map((tag) => ({ tag, producer: 'ffmpeg', auto: true })),
                fallback: { set: false, tag: '', active: false, stall: 0 },
            };
        case 'caspar_fork_queue_clear': {
            mutate();
            engine.log.push(`CLEAR${args.after ? ` AFTER ${args.after}` : ''}${args.expect ? ` EXPECT ${args.expect}` : ''}`);
            if (args.expect && args.expect !== engine.foreground) return { code: 409, body: '409 QUEUE CLEAR CONFLICT' };
            if (args.after) {
                const at = engine.waiting.indexOf(args.after);
                if (at < 0) return { code: 404, body: '404 QUEUE CLEAR FAILED' };
                engine.waiting = engine.waiting.slice(0, at + 1);
            } else {
                engine.waiting = [];
            }
            return { code: 201, body: '201 QUEUE CLEAR OK' };
        }
        case 'caspar_fork_item': {
            mutate();
            const { verb, item } = args;
            engine.log.push(`${verb.toUpperCase()} ${item.tag}${item.auto ? ' AUTO' : ''}${item.expect ? ` EXPECT ${item.expect}` : ''}`);
            if (item.expect && item.expect !== engine.foreground) return { code: 409, body: '409 QUEUE CONFLICT' };
            if (verb === 'loadbg') engine.waiting = [item.tag, ...engine.waiting.slice(1)];
            else engine.waiting.push(item.tag);
            return { code: 202, body: '202 OK' };
        }
        case 'caspar_fork_queue_remove':
            engine.log.push(`REMOVE ${args.tag}`);
            engine.waiting = engine.waiting.filter((t) => t !== args.tag);
            return { code: 202, body: '202 QUEUE REMOVE OK' };
        case 'caspar_fork_onair':
            engine.log.push(`ONAIR ${args.tag} x${args.actions.length}`);
            return args.actions.map(() => ({ code: 202, body: '202 ONAIR OK' }));
        case 'caspar_send_command':
            engine.log.push(args.cmd);
            if (args.cmd === 'PLAY 1-10') engine.foreground = engine.waiting.shift() ?? '';
            return '202 OK';
        case 'verify_playback_ready':
            return { ready: true, fileExists: true, hasDbEntry: true, hasSidecar: true, qcPassed: true, mezzanineOk: true, warnings: [], durationMs: 10_000, fpsNum: 25, fpsDen: 1, error: '' };
        case 'compute_frame_trim': {
            const inFrame = Math.round((args.trimInMs || 0) / 40);
            const outFrame = Math.round((args.trimOutMs || 10_000) / 40);
            return { in_frame: inFrame, out_frame: outFrame, duration_frames: outFrame - inFrame, fps_rational: '25/1' };
        }
        case 'prepare_caspar_media_path':
            return String(args.path).replace('D:/media/', '');
        default:
            return null;
    }
}

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn((cmd: string, args?: any) => Promise.resolve(fakeInvoke(cmd, args))),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
    emit: vi.fn().mockResolvedValue(undefined),
}));

import { invoke } from '@tauri-apps/api/core';
import { setActivePinia, createPinia } from 'pinia';
import {
    applyForkFallbackSettings,
    casparPlayoutService,
    engineRecovery,
    isCasparConnected,
    __playoutQueueTestHooks as queue,
    __forkTestHooks as fork,
} from '../caspar';
import { releaseAssetsBeforeDelete } from '../../lib/assetRelease';
import { useRundownStore } from '../../stores/rundown';
import { useSettingsStore } from '../../stores/settings';
import { fallbackHealth, resetFallbackHealth } from '../../lib/fallbackHealth';

const item = (id: string, extra: Record<string, unknown> = {}) =>
    ({
        id,
        playoutvueId: `asset-${id}`,
        type: 'video',
        filename: `${id}.mp4`,
        path: `D:/media/${id}.mp4`,
        duration_ms: 10_000,
        trim_in_ms: 0,
        trim_out_ms: 10_000,
        ingestorStatus: 'ready',
        ...extra,
    }) as any;

let seq = 0;
const event = (kind: string, tag: string, reason = 'auto', file?: string) =>
    fork.handleEngineEvent({ seq: ++seq, kind, tag, frame: seq * 10, timeMs: 0, reason, ...(file ? { file } : {}) });

/** The engine cuts to the head of its queue, as an AUTO hand-over does. */
const engineCut = () => {
    const previous = engine.foreground;
    engine.foreground = engine.waiting.shift() ?? '';
    event('ended', previous, 'ended');
    event('offair', previous);
    if (engine.foreground) event('onair', engine.foreground);
};

const settle = async () => {
    for (let round = 0; round < 3; round += 1) {
        for (let i = 0; i < 40; i += 1) await Promise.resolve();
        await fork.syncIdle();
    }
};

const advances: Array<string | null> = [];

async function startOn(items: any[], index = 0) {
    queue.setState(items, null, false);
    await casparPlayoutService.play(items, index);
    await settle();
    // The take reaches air.
    event('onair', engine.foreground, 'take');
    await settle();
}

describe('fork mode playout', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        // The progress bar's rAF/visibility timer needs a DOM; not under test here.
        vi.spyOn(useRundownStore(), 'startPlaybackProgressTimer').mockImplementation(() => {});
        engine.foreground = '';
        engine.foregroundFrame = 0;
        engine.waiting = [];
        engine.log = [];
        engine.beforeNext = null;
        advances.length = 0;
        fillerListCode = 202;
        fallbackClipRefused = false;
        resetFallbackHealth();
        isCasparConnected.value = true;
        fork.setEngineMode('fork');
        casparPlayoutService.onAdvance((key) => advances.push(key));
    });

    afterEach(() => {
        fork.setEngineMode('unknown');
        isCasparConnected.value = false;
    });

    it('takes with QUEUE CLEAR, tagged LOADBG, ONAIR, PLAY, then queues two ahead', async () => {
        await startOn([item('a'), item('b'), item('c'), item('d')]);

        expect(engine.log.slice(0, 4)).toEqual(['CLEAR', 'LOADBG a', 'ONAIR a x4', 'PLAY 1-10']);
        expect(engine.foreground).toBe('a');
        expect(engine.waiting).toEqual(['b', 'c']);
        expect(engine.log).toContain('QUEUE b AUTO EXPECT a');
        expect(engine.log).toContain('QUEUE c AUTO EXPECT a');
        expect(fork.state()).toMatchObject({ foregroundTag: 'a', waitingTags: ['b', 'c'], currentKey: 'a' });
        // No untagged LOADBG and no PLAY of a clip: the take is the fork recipe.
        expect(engine.log.some((l) => l.startsWith('LOADBG 1-10') || l.startsWith('PLAY 1-10 "'))).toBe(false);
    });

    it('follows a natural cut from the onair event and refills', async () => {
        await startOn([item('a'), item('b'), item('c'), item('d')]);
        engine.log = [];

        engineCut();
        await settle();

        expect(fork.state().currentKey).toBe('b');
        expect(advances).toContain('b');
        expect(engine.waiting).toEqual(['c', 'd']);
        expect(engine.log).toEqual(['QUEUE d AUTO EXPECT b', 'ONAIR d x3']);
    });

    it('applies a rundown edit as CLEAR AFTER the kept prefix', async () => {
        const items = [item('a'), item('b'), item('c'), item('d')];
        await startOn(items);
        engine.log = [];

        // The operator deletes c: the window becomes b, d.
        await casparPlayoutService.refreshQueue([items[0], items[1], items[3]]);
        await settle();

        expect(engine.waiting).toEqual(['b', 'd']);
        expect(engine.log).toEqual(['CLEAR AFTER b EXPECT a', 'QUEUE d AUTO EXPECT a', 'ONAIR d x3']);
    });

    it('requeues a waiting row whose trim changed', async () => {
        const items = [item('a'), item('b'), item('c')];
        await startOn(items);
        engine.log = [];

        await casparPlayoutService.refreshQueue([items[0], { ...items[1], trim_in_ms: 2_000 }, items[2]]);
        await settle();

        expect(engine.log.slice(0, 2)).toEqual(['CLEAR EXPECT a', 'QUEUE b AUTO EXPECT a']);
        expect(engine.waiting).toEqual(['b', 'c']);
    });

    /** The styling in the graphics of a waiting row, as the engine will show it at the cut. */
    const queuedAccent = (tag: string) => {
        const call = vi.mocked(invoke).mock.calls.filter(([cmd, args]: any) => cmd === 'caspar_fork_onair' && args.tag === tag).at(-1) as any;
        return call[1].actions.at(-1).data.styling?.accentColor;
    };

    it('a new design reaches the rows already in the queue', async () => {
        const settings = useSettingsStore();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#111111' });
        await startOn([item('a'), item('b'), item('c')]);
        expect([queuedAccent('b'), queuedAccent('c')]).toEqual(['#111111', '#111111']);
        engine.log = [];

        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#222222' });
        await casparPlayoutService.reloadComplianceTemplate!();
        await settle();

        expect(engine.waiting).toEqual(['b', 'c']);
        expect([queuedAccent('b'), queuedAccent('c')]).toEqual(['#222222', '#222222']);
        expect(engine.foreground, 'the clip on air is left alone').toBe('a');
        expect(engine.log.some((line) => line.startsWith('PLAY') || line === 'CLEAR 1-10')).toBe(false);
    });

    it('a new design leaves the next clip alone close to the cut, and reaches it on air', async () => {
        const settings = useSettingsStore();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#111111' });
        await startOn([item('a'), item('b', { complianceRating: '16' }), item('c')]);
        const { durationMs } = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'caspar_register_playback').at(-1)![1] as any;
        expect(durationMs).toBeGreaterThan(3_000);
        engine.log = [];
        const now = Date.now;
        let ahead = durationMs - 1_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
        try {
            settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#222222' });
            await casparPlayoutService.reloadComplianceTemplate!();
            await settle();

            // Queued again now, `b` could not be ready in time: `a` would freeze on its last frame.
            expect(engine.log.filter((line) => /^(CLEAR|QUEUE)/.test(line))).toEqual(['CLEAR AFTER b EXPECT a', 'QUEUE c AUTO EXPECT a']);
            expect(engine.waiting).toEqual(['b', 'c']);
            expect([queuedAccent('b'), queuedAccent('c')]).toEqual(['#111111', '#222222']);
            vi.mocked(invoke).mockClear();

            engineCut();
            await settle();
            const drawn = vi.mocked(invoke).mock.calls.filter(([cmd]) => /cg_(add|update)/.test(cmd)) as any[];
            expect(drawn).toHaveLength(1);
            expect(drawn[0][1].data).toMatchObject({ rating: '16', styling: { accentColor: '#222222' } });

            // `c` was queued with the new design: nothing to draw again.
            ahead += durationMs;
            vi.mocked(invoke).mockClear();
            engineCut();
            await settle();
            expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => /cg_(add|update)/.test(cmd))).toEqual([]);
        } finally {
            clock.mockRestore();
        }
    });

    it.each(['trim', 'rating'])('a new %s still reaches the next clip at once close to the cut, with the new design', async (what) => {
        const settings = useSettingsStore();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#111111' });
        const items = [item('a'), item('b'), item('c')];
        await startOn(items);
        engine.log = [];
        const now = Date.now;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 9_000);
        try {
            settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#222222' });
            await casparPlayoutService.refreshQueue!([items[0], item('b', what === 'trim' ? { trim_out_ms: 8_000 } : { complianceRating: '18' }), items[2]]);
            await settle();
            expect(engine.log.slice(0, 2)).toEqual(['CLEAR EXPECT a', 'QUEUE b AUTO EXPECT a']);
            expect(queuedAccent('b')).toBe('#222222');
        } finally {
            clock.mockRestore();
        }
    });

    it('a STOP right after the cut is not undone by drawing the new design', async () => {
        const settings = useSettingsStore();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#111111' });
        await startOn([item('a'), item('b'), item('c')]);
        const now = Date.now;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 9_000);
        try {
            settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#222222' });
            await casparPlayoutService.reloadComplianceTemplate!();
            await settle();
            vi.mocked(invoke).mockClear();
            engineCut();
            await casparPlayoutService.stop();
            await settle();
            // The station logo stays (`none`, no tag); the row is not drawn again.
            expect(vi.mocked(invoke).mock.calls.filter(([cmd, args]: any) => args?.data?.rating !== 'none' && /cg_(add|update)/.test(cmd))).toEqual([]);
        } finally {
            clock.mockRestore();
        }
    });

    describe('a cut while the graphics are drawn again', () => {
        const rated = () => [item('a', { complianceRating: '8' }), item('b', { complianceRating: '16' }), item('c')];
        /** The rating the viewer is left with: the last one sent, by us or by the row's own `ONAIR` lines. */
        let onScreen: string[] = [];
        const lines = (tag: string) => vi.mocked(invoke).mock.calls.filter(([cmd, args]: any) => cmd === 'caspar_fork_onair' && args.tag === tag).at(-1) as any;
        const watch = (at: (cmd: string, args: any) => boolean, cut: () => void) => {
            const real = vi.mocked(invoke).getMockImplementation()!;
            let done = false;
            vi.mocked(invoke).mockImplementation(((cmd: string, args: any) => {
                if (!done && at(cmd, args)) { done = true; cut(); }
                if (/cg_(add|update)/.test(cmd)) onScreen.push(args.data.rating);
                return real(cmd, args);
            }) as any);
            return () => { expect(done).toBe(true); vi.mocked(invoke).mockImplementation(real); };
        };
        const cut = () => { onScreen.push(lines('b')[1].actions.at(-1).data.rating); engineCut(); };
        beforeEach(() => { onScreen = []; });

        it.each([['its layers are cleared', 'caspar_clear_layer'], ['its command is on the way', 'caspar_cg_update']])('ends on the new row (%s)', async (_what, command) => {
            const items = rated();
            await startOn(items);
            const restore = watch((cmd) => cmd === command, cut);
            await casparPlayoutService.applyComplianceForItem!(items[0]);
            await settle();
            restore();
            expect(onScreen.at(-1)).toBe('16');
        });

        it.each(['caspar_clear_layer', 'caspar_cg_add'])('ends on the new row after a deploy (at %s)', async (command) => {
            await startOn(rated());
            let clears = 0;
            // The second clear is past the point where the row to draw was chosen.
            const restore = watch((cmd) => cmd === command && (command !== 'caspar_clear_layer' || ++clears === 2), cut);
            await casparPlayoutService.reloadComplianceTemplate!();
            await settle();
            restore();
            expect(onScreen.at(-1)).toBe('16');
        });

        it('ends on the new row when the engine says so only after our command', async () => {
            const items = rated();
            await startOn(items);
            const restore = watch((cmd) => cmd === 'caspar_cg_update', () => onScreen.push('16'));
            await casparPlayoutService.applyComplianceForItem!(items[0]);
            restore();
            expect(onScreen.at(-1), 'ours went last').toBe('8');
            vi.mocked(invoke).mockClear();
            engineCut();
            await settle();
            const drawn = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'caspar_cg_update') as any[];
            expect(drawn.map((call) => call[1].data.rating)).toEqual(['16']);
        });

        it('a STOP while the template is loaded again keeps the rating off', async () => {
            await startOn(rated());
            let stopping: Promise<unknown> | undefined;
            let clears = 0;
            const restore = watch((cmd, args) => cmd === 'caspar_clear_layer' && args.layer === 32 && ++clears === 2, () => { stopping = casparPlayoutService.stop(); });
            await casparPlayoutService.reloadComplianceTemplate!();
            await stopping;
            await settle();
            restore();
            // Only the bare logo is drawn after a STOP.
            expect([...new Set(onScreen)]).toEqual(['none']);
        });

        it('a STOP meanwhile keeps the rating off', async () => {
            const items = rated();
            await startOn(items);
            let stopping: Promise<unknown> | undefined;
            const restore = watch((cmd) => cmd === 'caspar_clear_layer', () => { stopping = casparPlayoutService.stop(); });
            await casparPlayoutService.applyComplianceForItem!(items[0]);
            await stopping;
            await settle();
            restore();
            // Only the bare logo is drawn after a STOP.
            expect([...new Set(onScreen)]).toEqual(['none']);
        });
    });

    it('the same design leaves the queue alone, whatever the order of its keys', async () => {
        const settings = useSettingsStore();
        settings.cgAdvisoryConfig = { accentColor: '#111111', logoOffset: { x: 1, y: 2 } } as any;
        const items = [item('a'), item('b'), item('c')];
        await startOn(items);
        engine.log = [];

        settings.cgAdvisoryConfig = { logoOffset: { y: 2, x: 1 }, accentColor: '#111111' } as any;
        await casparPlayoutService.refreshQueue!(items);
        await settle();

        expect(engine.log.filter((line) => /^(CLEAR|QUEUE)/.test(line))).toEqual([]);
    });

    it('has the next clip ready before it empties the queue', async () => {
        const items = [item('a'), item('b'), item('c')];
        await startOn(items);
        vi.mocked(invoke).mockClear();

        await casparPlayoutService.refreshQueue!([items[0], item('b', { trim_out_ms: 8_000 }), items[2]]);
        await settle();

        const calls = vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);
        const cleared = calls.indexOf('caspar_fork_queue_clear');
        expect(calls.indexOf('verify_playback_ready')).toBeGreaterThan(-1);
        expect(calls.indexOf('verify_playback_ready')).toBeLessThan(cleared);
        expect(calls[cleared + 1]).toBe('caspar_fork_item');
        expect(engine.waiting).toEqual(['b', 'c']);
    });

    it.each([['ended', 'fallback'], ['fallback', 'ended']])('takes the next row when the clip ends while its queue is rebuilt (%s first)', async (first) => {
        const items = [item('a'), item('b'), item('c')];
        await startOn(items);
        engine.log = [];

        // The clip ends after the CLEAR and before the QUEUE: nothing waits.
        engine.beforeNext = () => {
            engine.beforeNext = () => {
                engine.foreground = 'fallback';
                if (first === 'ended') event('ended', 'a', 'ended');
                event('onair', 'fallback', 'ended');
                if (first !== 'ended') event('ended', 'a', 'ended');
            };
        };
        await casparPlayoutService.refreshQueue!([items[0], item('b', { trim_out_ms: 8_000 }), items[2]]);
        await settle();
        await settle();

        expect(engine.log.slice(0, 2)).toEqual(['CLEAR EXPECT a', 'QUEUE b AUTO EXPECT a']);
        expect(fork.state().currentKey).toBe('b');
        expect(engine.foreground).toMatch(/^b(:t\d+)?$/);
        expect(engine.log.filter((line) => line === 'PLAY 1-10')).toHaveLength(1);
    });

    it('a row the operator takes again while the queue is rebuilt stays on air', async () => {
        const items = [item('a'), item('b'), item('c')];
        await startOn(items);

        let taking: Promise<unknown> | undefined;
        engine.beforeNext = () => {
            engine.beforeNext = () => {
                engine.foreground = 'fallback';
                event('onair', 'fallback', 'ended');
                event('ended', 'a', 'ended');
                taking = casparPlayoutService.play(items, 0);
            };
        };
        await casparPlayoutService.refreshQueue!([items[0], item('b', { trim_out_ms: 8_000 }), items[2]]);
        await settle();
        await taking;
        await settle();

        expect(engine.foreground).toMatch(/^a(:t\d+)?$/);
        expect(fork.state().currentKey).toBe('a');
    });

    it('takes a live row once when the clip before it ends on the fallback', async () => {
        await startOn([item('a'), item('live', { type: 'live', path: 'DECKLINK 1' }), item('c')]);
        engine.foreground = 'fallback';
        event('onair', 'fallback', 'ended');
        event('ended', 'a', 'ended');
        await settle();
        expect(fork.state().currentKey).toBe('live');
        expect(engine.log.filter((line) => /^PLAY 1-20 DECKLINK 1 TAG live:/.test(line))).toHaveLength(1);
    });

    it('ignores a late "ended" of an earlier play of the row', async () => {
        const items = [item('a'), item('b')];
        await startOn(items);
        await casparPlayoutService.play(items, 0);
        await settle();
        event('onair', engine.foreground, 'take');
        await settle();
        event('ended', 'a', 'ended');
        await settle();
        expect(fork.state().currentKey).toBe('a');
        expect(engine.foreground).toMatch(/^a:t\d+$/);
    });

    it('a cut during an edit is refused (409) and the queue is rebuilt behind the new item', async () => {
        const items = [item('a'), item('b'), item('c'), item('d'), item('e')];
        await startOn(items);
        engine.log = [];

        // The engine cuts a -> b just before the edit's CLEAR lands.
        engine.beforeNext = () => {
            engine.foreground = engine.waiting.shift() ?? '';
        };
        await casparPlayoutService.refreshQueue([items[0], items[1], items[3], items[4]]);
        await settle();
        expect(engine.log[0]).toBe('CLEAR AFTER b EXPECT a');
        expect(engine.foreground).toBe('b');

        // The onair event for b arrives: PlayOut follows it and plans behind b.
        event('onair', 'b');
        await settle();
        expect(fork.state().currentKey).toBe('b');
        expect(engine.waiting).toEqual(['d', 'e']);
        expect(engine.log).toContain('CLEAR EXPECT b');
    });

    it('a take fences the old queue: its late cut cannot claim the channel', async () => {
        const items = [item('a'), item('b'), item('c'), item('d')];
        await startOn(items);

        const taking = casparPlayoutService.play(items, 3);
        // The engine cuts a -> b from the old queue before the take's CLEAR.
        event('onair', 'b');
        await taking;
        await settle();

        expect(fork.state().currentKey).toBe('d');
        expect(advances).not.toContain('b');
        expect(engine.foreground).toBe('d');
    });

    it('a re-take of the on-air row gets its own tag', async () => {
        const items = [item('a'), item('b')];
        await startOn(items);
        engine.log = [];

        await casparPlayoutService.play(items, 0);
        await settle();

        const loadbg = engine.log.find((l) => l.startsWith('LOADBG'));
        expect(loadbg).toMatch(/^LOADBG a:t\d+$/);
        event('onair', engine.foreground, 'take');
        await settle();
        expect(fork.state().currentKey).toBe('a');
    });

    it('takes a live row explicitly when the clip before it ends', async () => {
        const items = [item('a'), item('live', { type: 'live', path: 'DECKLINK 1' }), item('c')];
        await startOn(items);
        // Nothing can be queued behind a: the next row is live.
        expect(engine.waiting).toEqual([]);

        event('ended', 'a', 'ended');
        await settle();

        expect(fork.state().currentKey).toBe('live');
        expect(engine.log).toContainEqual(expect.stringMatching(/^PLAY 1-20 DECKLINK 1 TAG live:/));
    });

    it('removes a queued row before its asset is deleted, and keeps it out', async () => {
        await startOn([item('a'), item('b'), item('c'), item('d')]);
        engine.log = [];

        const release = releaseAssetsBeforeDelete(['asset-b']);
        expect(release).not.toBeNull();
        await release;
        await settle();

        expect(engine.log[0]).toBe('REMOVE b');
        expect(engine.waiting).not.toContain('b');
        expect(engine.waiting).toEqual(['c', 'd']);
    });

    it('stops at the end of the rundown like the stock path without "fill on dry"', async () => {
        useSettingsStore().updateSettings({ forkFillOnDry: false });
        await startOn([item('a')]);
        expect(engine.waiting).toEqual([]);

        event('ended', 'a', 'ended');
        await settle();

        expect(fork.state().currentKey).toBeNull();
        expect(engine.log).toContain('CLEAR 1-10');
        expect(advances[advances.length - 1]).toBeNull();
    });

    it('F1: a natural end of the rundown leaves the fallback on air', async () => {
        await startOn([item('a')]);

        event('ended', 'a', 'ended');
        event('offair', 'a');
        event('onair', 'fallback:1', 'ended', 'promo_a.mov');
        await settle();

        expect(fork.state().currentKey).toBeNull();
        expect(engine.log).not.toContain('CLEAR 1-10');
        expect(advances[advances.length - 1]).toBeNull();
        expect(fallbackHealth.rundownFinished).toBe(true);
        expect(fallbackHealth.onAir).toMatchObject({ file: 'promo_a.mov', count: 1 });

        // The next filler of the same run only updates the readout.
        event('onair', 'fallback:2', 'ended', 'promo_b.mov');
        await settle();
        expect(fallbackHealth.onAir).toMatchObject({ file: 'promo_b.mov', count: 2 });
        expect(fork.state().foregroundTag).toBe('fallback:2');

        // Stop stays an explicit CLEAR.
        await casparPlayoutService.stop();
        expect(engine.log).toContain('CLEAR 1-10');
        expect(fallbackHealth.onAir).toBeNull();
        expect(fallbackHealth.rundownFinished).toBe(false);
    });

    // An older template on layer 32 draws the logo too: it stays there without the row
    // (graphicsLayers.test.ts has the logo on a layer of its own).
    it('STOP takes the rating off and leaves the station logo', async () => {
        await startOn([item('a', { complianceRating: '16', content_type: 'movie' })]);
        vi.mocked(invoke).mockClear();
        await casparPlayoutService.stop();

        const calls = vi.mocked(invoke).mock.calls as any[];
        const cleared = calls.filter(([cmd]) => cmd === 'caspar_clear_layer').map(([, args]) => args.layer);
        expect(cleared).not.toContain(30);
        expect(cleared).not.toContain(32);
        const drawn = calls.filter(([cmd]) => /cg_(add|update)/.test(cmd));
        // At once, and again when nothing of the row can run any more.
        expect(drawn).toHaveLength(2);
        expect(drawn[1][1]).toEqual(drawn[0][1]);
        expect(drawn[0][1]).toMatchObject({ layer: 32, data: { rating: 'none', show_tag: 'none', show_station_logo: true } });
    });

    // It cleared the crawl from the air but kept it as active: the button said CRAWL ON AIR,
    // starting it again took two clicks, and a reconnect put it back by itself.
    it('STOP turns the crawl off, also while the engine is away', async () => {
        const settings = useSettingsStore();
        await startOn([item('a')]);
        settings.updateSettings({ cgCrawlActive: true, cgCrawlText: 'ΕΚΤΑΚΤΟ' });
        await casparPlayoutService.stop();
        expect(settings.cgCrawlActive).toBe(false);
        expect(settings.cgCrawlText).toBe('ΕΚΤΑΚΤΟ');

        settings.updateSettings({ cgCrawlActive: true });
        isCasparConnected.value = false;
        await casparPlayoutService.stop();
        expect(settings.cgCrawlActive).toBe(false);
    });

    it('F1: also when the fallback reaches air before the ended event', async () => {
        await startOn([item('a')]);

        event('onair', 'fallback:1', 'ended', 'promo_a.mov');
        await settle();
        event('ended', 'a', 'ended');
        await settle();

        expect(fork.state().currentKey).toBeNull();
        expect(engine.log).not.toContain('CLEAR 1-10');
        expect(fallbackHealth.rundownFinished).toBe(true);
    });

    it('a flagged last row is skipped once: the fillers stay, and a later "ready" does not take it', async () => {
        const warn = vi.spyOn(console, 'warn');
        await startOn([item('a'), item('b', { ingestorStatus: 'error' })]);
        expect(engine.waiting).toEqual([]);

        event('ended', 'a', 'ended');
        event('offair', 'a');
        event('onair', 'fallback:1', 'ended', 'promo_a.mov');
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 400));

        const skips = warn.mock.calls.filter((c) => String(c[0]).includes('Skipping item b.mp4')).length;
        expect(skips).toBeLessThanOrEqual(1);
        expect(fork.state().currentKey).toBeNull();
        expect(engine.log).not.toContain('CLEAR 1-10');
        expect(fallbackHealth.rundownFinished).toBe(true);

        // The library reconcile sets the row back to ready: nothing is taken.
        engine.log = [];
        useRundownStore().updateItem('b', { ingestorStatus: 'ready' });
        await new Promise((resolve) => setTimeout(resolve, 300));
        await settle();
        expect(engine.log.some((l) => l.startsWith('LOADBG'))).toBe(false);
        warn.mockRestore();
    });

    it('a flagged last row: same result when "ended" is handled before the fallback arrives', async () => {
        const warn = vi.spyOn(console, 'warn');
        await startOn([item('a'), item('b', { ingestorStatus: 'error' })]);

        event('ended', 'a', 'ended');
        await settle();
        event('offair', 'a');
        event('onair', 'fallback:1', 'ended', 'promo_a.mov');
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 400));

        expect(warn.mock.calls.filter((c) => String(c[0]).includes('Skipping item b.mp4')).length).toBeLessThanOrEqual(1);
        expect(fork.state().currentKey).toBeNull();
        expect(engine.log).not.toContain('CLEAR 1-10');
        expect(fallbackHealth.rundownFinished).toBe(true);
        warn.mockRestore();
    });

    it('fillers clear the advisory to the logo and the TP / rating layers', async () => {
        await startOn([item('a'), item('b', { ingestorStatus: 'processing' })]);
        const { invoke } = await import('@tauri-apps/api/core');
        const calls = vi.mocked(invoke).mock.calls;
        const before = calls.length;

        event('onair', 'fallback:1', 'ended', 'promo_a.mov');
        await settle();

        const after = calls.slice(before);
        const cleared = after.filter(([cmd]) => cmd === 'caspar_clear_layer').map(([, args]) => (args as any).layer);
        expect(cleared).toEqual(expect.arrayContaining([31, 34]));
        const cg = after.find(([cmd]) => cmd === 'caspar_cg_update' || cmd === 'caspar_cg_add');
        expect(cg).toBeTruthy();
        // A dry queue mid-rundown is not the end: the row stays PlayOut's.
        expect(fork.state().currentKey).toBe('a');
        expect(fallbackHealth.rundownFinished).toBe(false);
    });

    it('arms the filler folder with FALLBACK LIST, and the clip when the folder is refused', async () => {
        const settings = useSettingsStore();
        settings.updateSettings({ forkFillerFolder: 'D:\\fillers', forkFillerShuffle: true, forkFallbackClip: 'D:/fallback/slate.mov', forkStallTicks: 50 });
        await applyForkFallbackSettings();
        // F-e: the clip first, so the engine keeps it behind the list as the slate.
        expect(engine.log).toEqual(['FALLBACK D:/fallback/slate.mov', 'FALLBACK LIST D:/fillers SHUFFLE TAG fallback STALL 50']);
        expect(fallbackHealth.mode).toBe('list');

        engine.log = [];
        fillerListCode = 404;
        await applyForkFallbackSettings();
        expect(engine.log).toEqual([
            'FALLBACK D:/fallback/slate.mov',
            'FALLBACK LIST D:/fillers SHUFFLE TAG fallback STALL 50',
            'FALLBACK D:/fallback/slate.mov',
        ]);
        expect(fallbackHealth.mode).toBe('clip');
        expect(fallbackHealth.fillersUsable).toBe(false);
    });

    it('arms the fillers alone when no clip is set, and still when the clip is refused', async () => {
        const settings = useSettingsStore();
        settings.updateSettings({ forkFillerFolder: 'D:/fillers', forkFillerShuffle: false, forkFallbackClip: '', forkStallTicks: 50 });
        await applyForkFallbackSettings();
        expect(engine.log).toEqual(['FALLBACK LIST D:/fillers TAG fallback STALL 50']);

        engine.log = [];
        fallbackClipRefused = true;
        settings.updateSettings({ forkFallbackClip: 'D:/fallback/missing.mov' });
        await applyForkFallbackSettings();
        expect(engine.log).toEqual(['FALLBACK D:/fallback/missing.mov', 'FALLBACK LIST D:/fillers TAG fallback STALL 50']);
        expect(fallbackHealth.mode).toBe('list');
        expect(fallbackHealth.fillersUsable).toBe(true);
    });

    it('after a relaunch, fillers on air are not a foreign clip to adopt', async () => {
        queue.setState([item('a'), item('b')], null, false);
        engine.foreground = 'fallback:7';
        expect(await fork.adoptForkOnAir()).toBe(false);
        expect(fork.state().foregroundTag).toBe('fallback:7');
        expect(fallbackHealth.onAir).not.toBeNull();
        expect(engine.log).not.toContain('CLEAR 1-10');
    });

    it('a take after the fillers ends the "on fillers" state', async () => {
        await startOn([item('a')]);
        event('ended', 'a', 'ended');
        event('onair', 'fallback:1', 'ended', 'promo_a.mov');
        await settle();
        expect(fallbackHealth.onAir).not.toBeNull();

        await casparPlayoutService.play([item('a')], 0);
        await settle();
        event('onair', engine.foreground, 'take');
        await settle();
        expect(fallbackHealth.onAir).toBeNull();
        expect(fallbackHealth.rundownFinished).toBe(false);
    });

    it('the fallback going on air does not move the on-air row', async () => {
        // b is still being ingested: nothing can wait behind a.
        await startOn([item('a'), item('b', { ingestorStatus: 'processing' })]);
        expect(engine.waiting).toEqual([]);

        // The engine runs dry and shows its fallback clip.
        event('onair', 'fallback', 'ended');
        await settle();
        expect(fork.state().foregroundTag).toBe('fallback');
        expect(fork.state().currentKey).toBe('a');
        expect(fork.state().waitingTags).toEqual([]);
    });

    it('adopts the row on air by its tag after a relaunch and rebuilds the queue', async () => {
        const items = [item('a'), item('b'), item('c'), item('d')];
        queue.setState(items, null, false);
        // The engine kept playing while PlayOut was away: b (queued as b:2 by
        // the previous session) is 8 s in, with tags this session never saw.
        engine.foreground = 'b:2';
        engine.foregroundFrame = 400;
        engine.waiting = ['c', 'x'];

        expect(await fork.adoptForkOnAir()).toBe(true);
        await settle();

        expect(fork.state()).toMatchObject({ currentKey: 'b', foregroundTag: 'b:2' });
        expect(advances).toContain('b');
        // Unknown waiting tags are never trusted: cleared and queued again.
        expect(engine.log).toContain('CLEAR EXPECT b:2');
        expect(engine.waiting).toEqual(['c', 'd']);

        // 2 s are left: a new design now leaves the next clip alone here too.
        engine.log = [];
        useSettingsStore().updateCgAdvisoryFromDeployedPreset({ accentColor: '#222222' });
        await casparPlayoutService.refreshQueue!(items);
        await settle();
        expect(engine.log[0]).toBe('CLEAR AFTER c EXPECT b:2');
    });

    it('does not adopt the fallback or an empty layer', async () => {
        queue.setState([item('a')], null, false);
        engine.foreground = 'fallback';
        expect(await fork.adoptForkOnAir()).toBe(false);
        engine.foreground = '';
        expect(await fork.adoptForkOnAir()).toBe(false);
    });

    it('an engine restart drops the queue state and enters the outage path', async () => {
        await startOn([item('a'), item('b'), item('c')]);
        expect(fork.state().waitingTags).toEqual(['b', 'c']);

        fork.engineInstanceChanged('event-seq-reset');

        expect(fork.state()).toMatchObject({ foregroundTag: null, waitingTags: [], clipTags: [] });
        expect(['outage', 'restoring']).toContain(engineRecovery.value.phase);
    });

    it('stock mode keeps the old path', async () => {
        fork.setEngineMode('stock');
        expect(releaseAssetsBeforeDelete(['asset-b'])).toBeNull();
    });
});

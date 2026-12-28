// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ForkEngine, seeded } from './forkEngine';

/**
 * The last take wins, whatever happens around it: a live row before or after it, the end of the
 * row on air, a connection that is still being made, a report of the engine that comes late.
 */
let engine: ForkEngine;
/** What Aether wrote for the next one, and what that one reads. */
let checkpoints: any[] = [];
let boot: any = null;
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn((cmd: string, args?: any) => {
    if (cmd === 'recovery_checkpoint_update') checkpoints.push(args);
    return cmd === 'recovery_boot_info' ? Promise.resolve(boot) : engine.invoke(cmd, args);
}) }));
const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async (name: string, tell: (event: { payload: unknown }) => void) => { listeners.set(name, tell); return () => {}; }),
    emit: vi.fn().mockResolvedValue(undefined),
}));

let aether: typeof import('../caspar');
const row = (id: string, rating: string, extra: Record<string, unknown> = {}) => ({
    id, playoutvueId: `asset-${id}`, type: 'video', filename: `${id}.mp4`, path: `D:/media/${id}.mp4`,
    duration_ms: 60_000, trim_in_ms: 0, trim_out_ms: 60_000, ingestorStatus: 'ready', complianceRating: rating, ...extra,
}) as any;
const live = (id: string, rating: string) => row(id, rating, { type: 'live', path: `DECKLINK ${id}`, duration_ms: 0, plannedDuration: 600, trim_out_ms: 0 });
const ROWS = () => [row('a', '16'), row('b', '12'), row('c', '8'), live('L', '18'), row('d', 'k'), row('e', '16'), live('M', '12'), live('N', '8'), row('f', '18'), row('g', '12')];
/** The clips that wait behind each row. */
const BEHIND: Record<string, string> = { a: 'b,c', b: 'c', c: '', d: 'e', e: '', f: 'g', g: '' };

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Another rundown than `ROWS`, after the operator changed it. */
let edited: ReturnType<typeof ROWS> | null = null;
const take = (id: string) => {
    const items = edited ?? ROWS();
    aether.casparPlayoutService.play(items, items.findIndex((item) => item.id === id)).catch(() => {});
};
const until = async (isSo: () => boolean) => { for (let at = 0; at < 20_000 && !isSo(); at += 5) await pass(5); };
/** The operator changes the rundown. */
const edit = async (change: (rows: ReturnType<typeof ROWS>) => ReturnType<typeof ROWS>) => {
    edited = change(ROWS());
    const { useRundownStore } = await import('../../stores/rundown');
    useRundownStore().playlists[0]!.items = edited;
    void aether.casparPlayoutService.refreshQueue!(edited);
};
const press = (id: string) => { if (id === 'STOP') void aether.casparPlayoutService.stop(); else take(id); };
/** Everything the viewer and the operator see. */
const now = () => ({
    clip: engine.onAir, live: engine.live, queue: engine.queue, badge: engine.badge, row: aether.__forkTestHooks.state().currentKey,
});
const onlyClip = (id: string) => ({ clip: id, live: '', queue: BEHIND[id], badge: ROWS().find((item) => item.id === id).complianceRating, row: id });
const onlyLive = (id: string) => ({ live: `DECKLINK ${id}`, queue: '', badge: ROWS().find((item) => item.id === id).complianceRating, row: id });
const right = (id: string) => (id === id.toUpperCase() ? onlyLive(id) : onlyClip(id));

/** The clip under a live source is not heard, and anything else is, but for the way of a command. */
const SILENCE_MS = 60;
const heard = () => ({ volume: engine.live ? 0 : 1, silence: Math.min(engine.longestSilence, SILENCE_MS) });

/** The real clock of the row on air. */
let hasClock = false;

async function open() {
    vi.resetModules();
    aether = await import('../caspar');
    const { useRundownStore } = await import('../../stores/rundown');
    const store = useRundownStore();
    if (!hasClock) vi.spyOn(store, 'startPlaybackProgressTimer').mockImplementation(() => {});
    store.playlists[0]!.items = ROWS();
    engine.tell = (report) => aether.__forkTestHooks.handleEngineEvent(report);
    engine.tellLeft = (tag) => aether.__forkTestHooks.liveLeft(tag);
}
/** The source of the Live button. */
async function studio() {
    const { useSettingsStore } = await import('../../stores/settings');
    useSettingsStore().updateSettings({ liveInputSourceName: 'STUDIO' });
}
async function connected() {
    await open();
    void aether.casparPlayoutService.connect();
    await pass(3000);
}
/** `id` is on air, with its queue. */
async function onAir(id: string) {
    await connected();
    take(id);
    await pass(2000);
    expect(now()).toMatchObject(right(id));
    engine.log = [];
}

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    setActivePinia(createPinia());
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    engine = new ForkEngine();
    edited = null;
    checkpoints = [];
    boot = null;
    hasClock = false;
});
afterEach(() => {
    aether.isCasparConnected.value = false;
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('a take next to a live row', () => {
    for (const [first, second] of [['L', 'd'], ['d', 'L'], ['L', 'M'], ['L', 'L']] as const) {
        for (const gap of [0, 5, 15, 25, 40, 60, 90, 130, 400]) {
            it(`${first}, ${gap} ms later ${second}`, async () => {
                await onAir('a');
                take(first);
                await pass(gap);
                take(second);
                await pass(3000);
                expect(now(), engine.log.join(', ')).toMatchObject(right(second));
            });
        }
    }
    for (const gap of [20, 60, 100, 160]) {
        it(`a clip between two live rows, ${gap} ms apart`, async () => {
            await onAir('L');
            take('d');
            await pass(gap);
            take('M');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
        });
        it(`two clips after a live row, ${gap} ms apart`, async () => {
            await onAir('L');
            take('d');
            await pass(gap);
            take('a');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
        });
    }
    it('the clip under a live row that ends does not touch the live row', async () => {
        engine.hasFallback = true;
        engine.clipMs = (id) => (id === 'a' ? 5_000 : 60_000);
        await onAir('a');
        take('N');
        await pass(10_000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('N'));
    });
});

describe('a take while the row on air ends', () => {
    for (const hasFallback of [false, true]) for (const before of [0, 10, 25, 50, 90]) {
        it(`the same row, ${before} ms before its end${hasFallback ? ', with a fallback' : ''}`, async () => {
            engine.hasFallback = hasFallback;
            let isFirst = true;
            engine.clipMs = (id) => {
                if (id !== 'c' || !isFirst) return 60_000;
                isFirst = false;
                return 5_000;
            };
            engine.prepareMs = 80;
            await onAir('c');
            await pass(engine.endsAt - Date.now() - before);
            take('c');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('c'));
        });
    }
    it('the last row of the rundown, taken while the fallback comes up', async () => {
        engine.hasFallback = true;
        engine.prepareMs = 80;
        engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
        await onAir('c');
        await pass(engine.endsAt - Date.now() - 40);
        take('g');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('g'));
    });
});

describe('a take while Aether connects', () => {
    for (const gap of [0, 10, 20, 40, 60, 80, 100, 130, 160, 200, 260]) {
        it(`one take after ${gap} ms`, async () => {
            engine.put('a', ['b', 'c']);
            await open();
            void aether.casparPlayoutService.connect();
            await pass(gap);
            take('d');
            await pass(5000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
        });
        it(`two takes after ${gap} ms`, async () => {
            engine.put('a', ['b', 'c']);
            await open();
            void aether.casparPlayoutService.connect();
            await pass(gap);
            take('d');
            await pass(8);
            take('b');
            await pass(5000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('b'));
            expect(engine.log.filter((line) => line === 'PLAY 1-10')).toHaveLength(1);
        });
    }
});

describe('STOP while Aether connects', () => {
    for (const gap of [0, 10, 20, 40, 60, 80, 100, 130, 160, 200, 260]) for (const first of ['', 'd'] as const) {
        it(`${first ? 'a take and STOP' : 'STOP'} after ${gap} ms`, async () => {
            engine.put('a', ['b', 'c']);
            await open();
            void aether.casparPlayoutService.connect();
            await pass(gap);
            if (first) { take(first); await pass(8); }
            press('STOP');
            await pass(5000);
            expect(now(), engine.log.join(', ')).toMatchObject({ clip: '', live: '', queue: '', badge: expect.stringMatching(/^(none)?$/), row: null });
        });
        it(`${first ? 'a take, STOP' : 'STOP'} and a take after ${gap} ms`, async () => {
            engine.put('a', ['b', 'c']);
            await open();
            void aether.casparPlayoutService.connect();
            await pass(gap);
            if (first) { take(first); await pass(8); }
            press('STOP');
            await pass(8);
            take('b');
            await pass(5000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('b'));
        });
    }
});

describe('an engine that restarts while Aether connects to it', () => {
    for (const away of [50, 3000]) for (let gap = 0; gap <= 200; gap += 8) it(`away for ${away} ms, told after ${gap} ms: the row comes back`, async () => {
        await onAir('a');
        engine.crash();
        aether.isCasparConnected.value = false;
        await pass(away);
        engine.isDown = false;
        void aether.casparPlayoutService.connect();
        await pass(gap);
        aether.__forkTestHooks.engineInstanceChanged('new instance');
        await pass(20_000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
    });
});

describe('a take that fails', () => {
    for (const from of ['a', 'M'] as const) it(`its file is not there: ${from} goes on as before`, async () => {
        engine.missingRow = 'd';
        await onAir(from);
        take('d');
        await pass(3000);
        expect(aether.manualTakeFailure.value?.itemId).toBe('d');
        if (from === 'a') expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
        // The rating is still the one of the live row.
        else expect(now(), engine.log.join(', ')).toMatchObject({ live: 'DECKLINK M', badge: '12' });
    });
    it('a live source that is refused over a live row: the next row that plays follows, not black', async () => {
        engine.refusedLive = 'DECKLINK N';
        await onAir('L');
        take('M');
        await pass(3000);
        // Nothing of the rundown is left under the live row.
        press('STOP');
        await pass(1000);
        take('M');
        await pass(3000);
        take('N');
        await pass(4000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
    });
    it('after a STOP: nothing comes by itself', async () => {
        engine.missingRow = 'd';
        engine.refusedLive = 'DECKLINK N';
        await onAir('M');
        press('STOP');
        await pass(1000);
        for (const id of ['d', 'N']) {
            take(id);
            await pass(6000);
            expect(engine.live || engine.onAir, engine.log.join(', ')).toBe('');
        }
    });
    it('a live source that is refused: the clip goes on, and so does its queue', async () => {
        engine.refusedLive = 'DECKLINK L';
        await onAir('a');
        take('L');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
    });
    it('its file is not there, and the row on air ends meanwhile: the next one follows', async () => {
        engine.missingRow = 'g';
        engine.prepareMs = 200;
        engine.clipMs = (id) => (id === 'a' ? 5_000 : 60_000);
        await onAir('a');
        await pass(engine.endsAt - Date.now() - 60);
        take('g');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('b'));
    });
    for (const early of [0, 40, 80, 150]) it(`its file is not there, and the fallback comes ${early} ms later: it has no rating`, async () => {
        engine.hasFallback = true;
        engine.missingRow = 'd';
        engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
        await onAir('c');
        engine.eventMs = () => 60;
        // The take gives up after its last attempt.
        await pass(engine.endsAt - Date.now() - 950 + early);
        take('d');
        let wrong = 0;
        for (let t = 0; t < 8000; t += 10) {
            await pass(10);
            if (engine.picture === 'fallback' && !engine.live && engine.badge !== 'none') wrong += 10;
        }
        expect(wrong, engine.log.join(', ')).toBeLessThanOrEqual(200);
    });
    for (const hasFallback of [false, true]) it(`the row on air ends meanwhile, and that is told late: the next one follows${hasFallback ? ', also from the fallback' : ''}`, async () => {
        engine.hasFallback = hasFallback;
        engine.missingRow = 'd';
        engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
        await onAir('c');
        engine.eventMs = () => 600;
        await pass(engine.endsAt - Date.now() - 700);
        take('d');
        await pass(5000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
    });
    for (const gap of [5, 100, 400, 800, 900, 1200]) it(`by itself, and M is taken ${gap} ms after it was tried: M stays`, async () => {
        engine.missingRow = 'd';
        engine.refusedLive = 'DECKLINK L';
        await onAir('M');
        // Refused, and nothing is under it: Aether tries d.
        take('L');
        while (!engine.log.some((line) => line === 'LOADBG d')) await pass(1);
        await pass(gap);
        take('M');
        await pass(5000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
    });
    for (const gap of [0, 5, 9, 15, 30]) it(`the Live button took a live row off ${gap} ms before: the next row that plays follows, not black`, async () => {
        engine.missingRow = 'd';
        await onAir('M');
        await studio();
        take('L');
        await pass(80);
        void aether.casparPlayoutService.cutToLive!();
        await pass(gap);
        take('d');
        await pass(6000);
        expect(engine.live || engine.picture, engine.log.join(', ')).not.toBe('');
    });
    for (const gap of [0, 100, 400, 900, 1500, 2500]) it(`a live source, over a live row: the Live button ${gap} ms later stays up`, async () => {
        engine.refusedLive = 'DECKLINK L';
        engine.missingRow = 'd';
        await onAir('M');
        await studio();
        take('L');
        await pass(200 + gap);
        void aether.casparPlayoutService.cutToLive!();
        await pass(8000);
        expect(engine.live, engine.log.join(', ')).toBe('STUDIO');
        expect(aether.isLiveActive.value).toBe(true);
        take('f');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
    });
    it('while Aether connects: the row on air is adopted all the same', async () => {
        engine.missingRow = 'd';
        engine.put('a', ['b', 'c']);
        await open();
        void aether.casparPlayoutService.connect();
        await pass(30);
        take('d');
        await pass(5000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
    });
});

describe('the Live button as a clip ends and a live row follows', () => {
    const at = [-10, 50, 76, 100, 150, 172, 200, 230, 252, 270, 300, 600];
    for (const source of ['of that row', 'of its own, and that row is refused']) for (const wayMs of [12, 40]) for (const gap of at) {
        it(`${gap} ms after the end, the source ${source}, way ${wayMs}: it never stays over the next take`, async () => {
            const { useSettingsStore } = await import('../../stores/settings');
            engine.wayMs = wayMs;
            engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
            if (source !== 'of that row') engine.refusedLive = 'DECKLINK L';
            await onAir('c');
            await studio();
            if (source === 'of that row') useSettingsStore().updateSettings({ liveInputSourceName: 'DECKLINK L' });
            await pass(engine.endsAt - Date.now() + gap);
            aether.casparPlayoutService.cutToLive!().catch(() => {});
            await pass(4000);
            expect(engine.live || engine.picture, engine.log.join(', ')).not.toBe('');
            // Lit only over a source, and never dark over the one of the button.
            if (engine.live === 'STUDIO' || !engine.live) expect(aether.isLiveActive.value, engine.log.join(', ')).toBe(!!engine.live);
            take('f');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
        });
    }
    for (const [wayMs, gap] of [[12, 85], [12, 100], [40, 200], [40, 240]] as const) it(`${gap} ms after the end, and both sources open, way ${wayMs}: the button is lit only for its own`, async () => {
        engine.wayMs = wayMs;
        engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
        await onAir('c');
        await studio();
        await pass(engine.endsAt - Date.now() + gap);
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(4000);
        expect(engine.live, engine.log.join(', ')).not.toBe('');
        expect(aether.isLiveActive.value, engine.log.join(', ')).toBe(engine.live === 'STUDIO');
    });
    it('and a clip is taken while both are on their way: the clip', async () => {
        engine.wayMs = 40;
        engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
        engine.refusedLive = 'DECKLINK L';
        await onAir('c');
        await studio();
        await pass(engine.endsAt - Date.now() + 214);
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(80);
        take('f');
        await pass(4000);
        take('g');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('g'));
    });
});

describe('the rundown ends under the Live button', () => {
    beforeEach(async () => {
        engine.clipMs = (id) => (id === 'g' ? 8_000 : 60_000);
    });
    /** How long before the end of the last row the button is pressed. */
    const finish = async (before: number) => {
        await onAir('g');
        await studio();
        await pass(engine.endsAt - Date.now() - before);
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(before + 2000);
        expect(aether.isCasparPlaying.value).toBe(false);
        expect(engine.live).toBe('STUDIO');
        expect(aether.isLiveActive.value).toBe(true);
    };
    for (const hasFallback of [false, true]) for (const before of [5000, 600, 100]) for (const next of ['f', 'M', 'back', 'back, then f', 'STOP']) {
        it(`pressed ${before} ms before the end${hasFallback ? ', with a fallback' : ''}, then ${next}: the source goes`, async () => {
            engine.hasFallback = hasFallback;
            await finish(before);
            if (next.startsWith('back')) {
                aether.casparPlayoutService.returnFromLive!().catch(() => {});
                await pass(1000);
                expect(engine.live, engine.log.join(', ')).toBe('');
                expect(aether.isLiveActive.value).toBe(false);
                if (next === 'back') return;
            }
            press(next.replace('back, then ', ''));
            await pass(3000);
            expect(aether.isLiveActive.value).toBe(false);
            if (next === 'STOP') expect(engine.live, engine.log.join(', ')).toBe('');
            else expect(now(), engine.log.join(', ')).toMatchObject(right(next === 'M' ? 'M' : 'f'));
        });
    }
    it('and the engine starts again before Aether loses the connection: the button is dark', async () => {
        await finish(5000);
        engine.crash();
        engine.isDown = false;
        aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(3000);
        expect(aether.isLiveActive.value).toBe(false);
        take('f');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
    });
    for (const isNew of [true, false]) it(`and Aether connects again${isNew ? ' to an engine that started again: the button is dark' : ': the source is still there, and the button lit'}`, async () => {
        await finish(5000);
        if (isNew) engine.crash();
        aether.isCasparConnected.value = false;
        await pass(500);
        engine.isDown = false;
        aether.casparPlayoutService.connect().catch(() => {});
        await pass(20);
        // Rust sees that during the handshake.
        if (isNew) aether.__forkTestHooks.engineInstanceChanged('queue-info-instance');
        await pass(5000);
        expect(aether.isLiveActive.value, engine.log.join(', ')).toBe(!isNew);
        expect(engine.live).toBe(isNew ? '' : 'STUDIO');
        take('f');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
    });
});

describe('a clip that is taken over the source of the Live button', () => {
    /** `a` plays under it, or the rundown has ended. */
    const under = async (id: 'a' | 'end') => {
        engine.clipMs = (row) => (row === 'g' ? 5_000 : 60_000);
        await onAir(id === 'a' ? 'a' : 'g');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(8000);
        expect([engine.live, aether.isLiveActive.value]).toEqual(['STUDIO', true]);
        engine.log = [];
    };
    /** What the viewer saw, and how the button was, every 10 ms. */
    const watch = async (ms: number) => {
        const seen: string[] = [];
        for (let at = 0; at < ms; at += 10) {
            await pass(10);
            const view = `${engine.live || engine.onAir || 'black'}${aether.isLiveActive.value ? ' lit' : ''}`;
            if (seen.at(-1) !== view) seen.push(view);
        }
        return seen;
    };
    let store: ReturnType<typeof import('../../stores/rundown')['useRundownStore']>;
    const takeBy = {
        play: take,
        take: (id: string) => {
            store.selectedItemId = id;
            aether.casparPlayoutService.take!().catch(() => {});
        },
    };
    for (const id of ['a', 'end'] as const) for (const hasFallback of [false, true]) for (const by of ['play', 'take'] as const) {
        describe(`${id === 'a' ? 'a clip plays under it' : 'the rundown has ended'}${hasFallback ? ', with a fallback' : ''}, ${by}()`, () => {
            beforeEach(async () => { engine.hasFallback = hasFallback; await under(id); store = (await import('../../stores/rundown')).useRundownStore(); });

            it('it goes on the first frame, with nothing between', async () => {
                takeBy[by]('f');
                // `onair` is on its way for a moment.
                expect(await watch(3000), engine.log.join(', ')).toEqual(['STUDIO lit', 'f lit', 'f']);
                expect(now()).toMatchObject(right('f'));
            });
            for (const why of ['is not there', 'never shows a frame']) it(`the file ${why}: the source stays, and the button lit`, async () => {
                engine[why === 'is not there' ? 'missingRow' : 'stuckRow'] = 'd';
                takeBy[by]('d');
                expect(await watch(12_000), engine.log.join(', ')).toEqual(['STUDIO lit']);
                // Our engine goes on by itself from a clip that never shows a frame.
                if (why !== 'is not there') expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'e', row: 'e' });
                else if (id === 'a') expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'a', queue: 'b,c', row: 'a' });
                takeBy[by]('f');
                await pass(3000);
                expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
            });
            for (const gap of [0, 20, 60, 100, 150]) {
                it(`STOP ${gap} ms later: nothing stays`, async () => {
                    takeBy[by]('f');
                    await pass(gap);
                    press('STOP');
                    await pass(3000);
                    expect([engine.live, engine.onAir, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['', '', false]);
                });
                it(`the way back ${gap} ms later: the clip comes all the same`, async () => {
                    takeBy[by]('f');
                    await pass(gap);
                    void aether.casparPlayoutService.returnFromLive!();
                    await pass(3000);
                    expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
                    expect(aether.isLiveActive.value).toBe(false);
                });
            }
        });
    }
    for (const hasFallback of [false, true]) it(`it fails as the clip under it ends${hasFallback ? ', with a fallback' : ''}: the source stays, and the way back goes on with the rundown`, async () => {
        engine.hasFallback = hasFallback;
        engine.missingRow = 'd';
        engine.clipMs = (row) => (row === 'a' ? 12_000 : 60_000);
        await onAir('a');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(engine.endsAt - Date.now() - 300);
        take('d');
        expect(await watch(6000), engine.log.join(', ')).toEqual(['STUDIO lit']);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(6000);
        expect(engine.onAir, engine.log.join(', ')).toMatch(/^[be]$/);
        expect(now()).toMatchObject(right(engine.onAir));
    });
    it('the report of the clip is lost: the button goes dark all the same', async () => {
        engine.lost = ['f'];
        await under('end');
        take('f');
        await pass(3000);
        expect([engine.onAir, engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['f', '', false]);
    });
    for (const gap of [20, 400, 1500, 2500]) it(`pressed again ${gap} ms after a take that still waits: that source stays`, async () => {
        await under('end');
        engine.liveMs = 3000;
        void aether.casparPlayoutService.cutToLive!();
        await pass(190);
        take('e');
        await pass(gap);
        void aether.casparPlayoutService.cutToLive!();
        await pass(12_000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
    });
    // As it always was: a row that waits in the engine goes on under the source.
    it('a clip that comes by itself plays under it', async () => {
        engine.clipMs = (row) => (row === 'a' ? 5_000 : 60_000);
        await onAir('a');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(500);
        expect(await watch(8000), engine.log.join(', ')).toEqual(['STUDIO lit']);
        expect(now()).toMatchObject({ clip: 'b', queue: 'c', row: 'b' });
    });
});

describe('the Live button right after a take over a live row', () => {
    for (const gap of [0, 70, 200]) it(`${gap} ms later, and the engine reports the clip late: the button stays lit`, async () => {
        await onAir('M');
        await studio();
        engine.eventMs = () => 450;
        take('a');
        await pass(gap);
        void aether.casparPlayoutService.cutToLive!();
        await pass(4000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        take('f');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
    });
});

describe('a take that fails does not touch a clip that plays', () => {
    const CASES: Record<string, () => unknown> = {
        'is not in the rundown any more': () => edit((rows) => rows.filter((item) => item.id !== 'a')),
        'is there, but the engine does not say so': () => { engine.losesInfo = () => true; },
        'is of somebody else': () => { engine.put('foreign'); },
        'has no name': () => { engine.put(''); },
    };
    for (const [what, change] of Object.entries(CASES)) for (const id of ['d', 'N']) for (const isUnder of [false, true]) {
        it(`${id}, over one that ${what}${isUnder ? ', under the Live button, and then back' : ''}`, async () => {
            engine.missingRow = 'd';
            engine.refusedLive = 'DECKLINK N';
            await onAir('a');
            await studio();
            if (isUnder) { void aether.casparPlayoutService.cutToLive!(); await pass(1000); }
            await change();
            await pass(500);
            const clip = engine.onAir;
            engine.log = [];
            take(id);
            await pass(6000);
            if (isUnder) { void aether.casparPlayoutService.returnFromLive!(); await pass(6000); }
            expect([engine.onAir, engine.live], engine.log.join(', ')).toEqual([clip, '']);
            expect(engine.log.join(), engine.log.join(', ')).not.toMatch(/PLAY 1-10|-- /);
            engine.losesInfo = () => false;
            take('f');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
        });
    }
});

describe('a clip that is not in the rundown any more ends, after a take that failed over it', () => {
    const without = (id: string) => edit((rows) => rows.filter((item) => item.id !== id));
    /** a (20 s) is deleted under a live row, or as it plays. Then `id` fails over it. */
    const failed = async (id: 'd' | 'N') => {
        Object.assign(engine, { missingRow: 'd', refusedLive: 'DECKLINK N' });
        engine.clipMs = (row) => (row === 'a' ? 20_000 : 60_000);
        await onAir('a');
        await studio();
        if (id === 'N') { take('L'); await pass(2000); }
        await without('a');
        await pass(300);
        take(id);
        await pass(3000);
        expect([engine.onAir, engine.live], engine.log.join(', ')).toEqual(['a', '']);
        engine.log = [];
    };
    const next = { d: 'e', N: 'f' };
    for (const end of ['with a fallback', 'its last frame stays', 'black']) describe(end, () => {
        beforeEach(() => Object.assign(engine, { hasFallback: end === 'with a fallback', holdsLastFrame: end === 'its last frame stays' }));
        for (const id of ['d', 'N'] as const) {
            it(`${id}: it plays to its end, and then comes the row after ${id}`, async () => {
                await failed(id);
                await pass(engine.endsAt - Date.now() - 1);
                expect(engine.log.join()).not.toMatch(/LOADBG|PLAY|CLEAR 1-10/);
                await pass(3000);
                expect(now(), engine.log.join(', ')).toMatchObject(right(next[id]));
            });
            it(`${id}: STOP before its end: nothing comes`, async () => {
                await failed(id);
                await pass(engine.endsAt - Date.now() - 1000);
                void aether.casparPlayoutService.stop();
                await pass(10_000);
                expect([engine.live, aether.__forkTestHooks.state().currentKey]).toEqual(['', null]);
                expect(engine.log.join()).not.toMatch(/LOADBG|PLAY/);
            });
            for (const before of [0, 40, 100, 300]) it(`${id}: a take ${before} ms before its end: only that`, async () => {
                await failed(id);
                await pass(engine.endsAt - Date.now() - before);
                take('g');
                await pass(5000);
                expect(now(), engine.log.join(', ')).toMatchObject(right('g'));
                expect(engine.log.join()).not.toMatch(new RegExp(`-- ${next[id]}[:,]`));
            });
            it(`${id}: its row is back in the rundown: the row after it comes`, async () => {
                await failed(id);
                await edit((rows) => rows);
                await pass(engine.endsAt - Date.now() + 3000);
                expect(now(), engine.log.join(', ')).toMatchObject(right('b'));
            });
            it(`${id}: a clip of somebody else came over it: Aether does nothing`, async () => {
                await failed(id);
                engine.clipMs = () => 5000;
                engine.put('foreign');
                await pass(20_000);
                expect(engine.log.join(), engine.log.join(', ')).not.toMatch(/LOADBG|PLAY|CLEAR/);
            });
            it(`${id}: the Live button before its end: the rundown waits for the way back`, async () => {
                await failed(id);
                void aether.casparPlayoutService.cutToLive!();
                await pass(engine.endsAt - Date.now() + 5000);
                expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
                expect(engine.log.join()).not.toMatch(/LOADBG/);
                void aether.casparPlayoutService.returnFromLive!();
                await pass(3000);
                expect(now(), engine.log.join(', ')).toMatchObject(right(next[id]));
            });
        }
        it('it had ended under the live row already: the row after N comes at once', async () => {
            engine.refusedLive = 'DECKLINK N';
            engine.clipMs = (row) => (row === 'a' ? 5000 : 60_000);
            await onAir('a');
            take('L');
            await pass(1000);
            await without('a');
            await pass(8000);
            take('N');
            await pass(4000);
            // Over a fallback it stays as it was: the operator takes the next row.
            if (end === 'with a fallback') expect([engine.onAir, engine.live]).toEqual(['fallback', '']);
            else expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
        });
        it('it ended under a live row and the Live button, and then d fails: the way back goes on after d', async () => {
            engine.missingRow = 'd';
            engine.clipMs = (row) => (row === 'a' ? 5000 : 60_000);
            await onAir('a');
            await studio();
            take('L');
            await pass(1000);
            await without('a');
            void aether.casparPlayoutService.cutToLive!();
            await pass(8000);
            take('d');
            await pass(3000);
            expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
            void aether.casparPlayoutService.returnFromLive!();
            await pass(4000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('e'));
        });
        for (const before of [40, 100, 300]) it(`it ends ${before} ms after the take of d that fails: the row after d comes`, async () => {
            engine.missingRow = 'd';
            engine.clipMs = (row) => (row === 'a' ? 8000 : 60_000);
            await onAir('a');
            await without('a');
            await pass(engine.endsAt - Date.now() - before);
            take('d');
            await pass(6000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('e'));
        });
    });
    for (const gap of [10, 30, 40, 50, 60, 90, 200]) it(`Return, the Live button again ${gap} ms later, and Return: the rundown goes on`, async () => {
        Object.assign(engine, { hasFallback: true, missingRow: 'd' });
        engine.clipMs = (row) => (row === 'c' ? 4000 : 60_000);
        await onAir('c');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(engine.endsAt - Date.now() - 300);
        take('d');
        await pass(1000);
        await without('c');
        await pass(1000);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(gap);
        void aether.casparPlayoutService.cutToLive!();
        await pass(3000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(4000);
        expect([engine.onAir, engine.live], engine.log.join(', ')).toEqual(['e', '']);
    });
});

describe('a take of a file that is not ready leaves the queue in the engine: the row that the engine cuts in is not cut', () => {
    for (const isDeleted of [true, false]) for (const losesInfo of ['at the take', 'at the take and at the end']) for (const hasFallback of [false, true]) {
        it(`a ${isDeleted ? 'was deleted' : 'is in the rundown'}, no answer to QUEUE INFO ${losesInfo}${hasFallback ? ', with a fallback' : ''}`, async () => {
            engine.hasFallback = hasFallback;
            engine.holdsLastFrame = !hasFallback;
            engine.clipMs = (row) => (row === 'a' ? 12_000 : 60_000);
            await onAir('a');
            await edit((rows) => rows.filter((item) => item.id !== 'a' || !isDeleted).map((item) => (item.id === 'd' ? { ...item, ingestorStatus: 'processing' } : item)));
            await pass(300);
            engine.losesInfo = () => true;
            take('d');
            await pass(4000);
            expect([engine.onAir, engine.queue], engine.log.join(', ')).toEqual(['a', 'b,c']);
            engine.losesInfo = () => losesInfo.endsWith('end');
            engine.log = [];
            await pass(engine.endsAt - Date.now() + 5000);
            expect(engine.onAir, engine.log.join(', ')).toBe('b');
            expect(engine.log.filter((line) => line.startsWith('-- '))).toHaveLength(1);
            expect(engine.log.join()).not.toMatch(/LOADBG|PLAY 1-10/);
        });
    }
});

describe('the last frame of a row that ended stays up, and a take over it fails: the rundown goes on', () => {
    beforeEach(() => { engine.holdsLastFrame = true; });
    for (const id of ['M', 'N']) it(`c ended under L, and ${id} is refused`, async () => {
        engine.refusedLive = `DECKLINK ${id}`;
        engine.clipMs = (row) => (row === 'c' ? 5000 : 60_000);
        await onAir('c');
        take('L');
        await pass(8000);
        take(id);
        await pass(4000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
    });
    for (const before of [600, 300, 100, 20]) {
        it(`d is not there, taken ${before} ms before the end of c`, async () => {
            engine.missingRow = 'd';
            engine.clipMs = (row) => (row === 'c' ? 5000 : 60_000);
            await onAir('c');
            await pass(engine.endsAt - Date.now() - before);
            take('d');
            await pass(5000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        });
        it(`d is not there, taken ${before} ms before the end of the last row: the rundown is over`, async () => {
            engine.missingRow = 'd';
            engine.clipMs = (row) => (row === 'g' ? 5000 : 60_000);
            await onAir('g');
            await pass(engine.endsAt - Date.now() - before);
            take('d');
            await pass(5000);
            // As at any end of the rundown: that frame, and no row.
            expect([engine.onAir, engine.live, aether.__forkTestHooks.state().currentKey], engine.log.join(', ')).toEqual(['g', '', null]);
        });
    }
    it('the Live button comes over it: the rundown waits', async () => {
        engine.missingRow = 'd';
        engine.clipMs = (row) => (row === 'c' ? 5000 : 60_000);
        await onAir('c');
        await studio();
        await pass(engine.endsAt - Date.now() - 300);
        take('d');
        await pass(150);
        void aether.casparPlayoutService.cutToLive!();
        await pass(5000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
    });
});

for (const holdsLastFrame of [false, true]) it(`the way back does not go back to a row from before two live rows, ${holdsLastFrame ? 'last frame held' : 'fallback'}`, async () => {
    Object.assign(engine, { hasFallback: !holdsLastFrame, holdsLastFrame, missingRow: 'g' });
    engine.clipMs = (row) => (row === 'e' ? 4000 : 60_000);
    await onAir('e');
    await studio();
    await pass(5000);
    take('N');
    await pass(3000);
    void aether.casparPlayoutService.cutToLive!();
    await pass(1000);
    take('g');
    await pass(3000);
    void aether.casparPlayoutService.returnFromLive!();
    await pass(4000);
    expect([engine.onAir, engine.live], engine.log.join(', ')).toEqual([holdsLastFrame ? 'e' : 'fallback', '']);
});

it('the engine does not answer when a row ends that was picked up again after a failed take: the rundown waits for the operator', async () => {
    Object.assign(engine, { holdsLastFrame: true });
    engine.clipMs = (row) => (row === 'c' ? 8000 : 60_000);
    await onAir('c');
    await edit((rows) => rows.map((item) => (item.id === 'd' ? { ...item, ingestorStatus: 'processing' } : item)));
    await pass(300);
    engine.losesInfo = () => true;
    take('d');
    await pass(2000);
    engine.losesInfo = () => false;
    aether.isCasparConnected.value = false;
    void aether.casparPlayoutService.connect();
    await pass(3000);
    expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'c' });
    engine.losesInfo = () => true;
    await pass(8000);
    expect([engine.onAir, engine.live], engine.log.join(', ')).toEqual(['c', '']);
    engine.losesInfo = () => false;
    take('L');
    await pass(3000);
    expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
});

for (const isThere of [true, false]) for (const gap of [20, 100, 200, 300]) {
    it(`a take that ${isThere ? 'is not ready' : 'is not there'}, and ${gap} ms later a good one: the row after that one starts once`, async () => {
        engine.missingRow = isThere ? '' : 'd';
        engine.clipMs = (id) => (id === 'b' ? 6000 : 60_000);
        await onAir('a');
        await edit((rows) => rows.map((item) => (item.id === 'd' && isThere ? { ...item, ingestorStatus: 'processing' } : item)));
        await pass(300);
        take('d');
        await pass(gap);
        take('b');
        await pass(12_000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('c'));
        expect(engine.log.filter((line) => line.startsWith('-- c')), engine.log.join(', ')).toHaveLength(1);
    });
}

describe('a filler ends while a take fails', () => {
    const fail = async (after: number) => {
        engine.report('onair', 'fallback:1', 'auto');
        await pass(500);
        engine.missingRow = 'a';
        take('a');
        await pass(after);
        engine.report('ended', 'fallback:1', 'ended');
        engine.report('onair', 'fallback:2', 'auto');
        await pass(3000);
    };
    for (const after of [0, 40, 100, 300]) {
        it(`${after} ms after it: the fillers stay`, async () => {
            Object.assign(engine, { hasFallback: true, stuckRow: 'g' });
            await onAir('b');
            take('g');
            await pass(5000);
            expect(engine.onAir).toBe('fallback');
            await fail(after);
            expect(engine.onAir, engine.log.join(', ')).toBe('fallback');
        });
        it(`${after} ms after it, under the Live button: the way back goes on after the row that ended`, async () => {
            Object.assign(engine, { hasFallback: true, missingRow: 'd' });
            engine.clipMs = (row) => (row === 'c' ? 4000 : 60_000);
            await onAir('c');
            await studio();
            void aether.casparPlayoutService.cutToLive!();
            await pass(engine.endsAt - Date.now() - 300);
            take('d');
            await pass(3000);
            await fail(after);
            void aether.casparPlayoutService.returnFromLive!();
            await pass(4000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        });
    }
});

describe('the way back from the Live button, after a take over it that failed as the clip under it ended', () => {
    const failed = async () => {
        engine.missingRow = 'd';
        engine.clipMs = (row) => (row === 'a' ? 12_000 : 60_000);
        await onAir('a');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(engine.endsAt - Date.now() - 300);
        take('d');
        await pass(6000);
        expect([engine.live, engine.onAir]).toEqual(['STUDIO', '']);
        engine.log = [];
    };
    for (const gap of [0, 5, 10, 20, 30, 45, 60, 90]) {
        it(`the Live button again ${gap} ms later: it stays up, and no row comes`, async () => {
            await failed();
            void aether.casparPlayoutService.returnFromLive!();
            await pass(gap);
            void aether.casparPlayoutService.cutToLive!();
            await pass(5000);
            expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        });
        it(`a take ${gap} ms later: only that`, async () => {
            await failed();
            void aether.casparPlayoutService.returnFromLive!();
            await pass(gap);
            take('f');
            await pass(5000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
        });
    }
});

describe('the way back from the Live button goes on with the row after the one that ended', () => {
    /** The clip c (4 s) and then the row `id` over it. L follows c. */
    const over = async (id: string, before: number) => {
        engine.refusedLive = 'DECKLINK N';
        engine.clipMs = (row) => (row === 'c' ? 4_000 : 60_000);
        await onAir('c');
        await studio();
        engine.missingRow = id;
        void aether.casparPlayoutService.cutToLive!();
        await pass(engine.endsAt - Date.now() - before);
        take(id);
        await pass(7000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(4000);
    };
    for (const hasFallback of [false, true]) for (const before of [0, 100, 300, 500]) for (const id of ['c', 'a', 'd', 'g']) {
        it(`${id} is not there, taken ${before} ms before its end${hasFallback ? ', with a fallback' : ''}`, async () => {
            engine.hasFallback = hasFallback;
            await over(id, before);
            expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        });
    }
    it('the last row never shows a frame: the fallback stays', async () => {
        engine.hasFallback = true;
        engine.stuckRow = 'g';
        await onAir('b');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        take('g');
        await pass(6000);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(4000);
        expect([engine.onAir, engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['fallback', '', false]);
    });
});

for (const prepareMs of [8, 100, 400]) for (const after of [0, 20, 60, 120, 240, 400]) {
    it(`the Live button ${after} ms after a clip that comes by itself began to be prepared (${prepareMs} ms): the source stays`, async () => {
        engine.refusedLive = 'DECKLINK L';
        engine.clipMs = (row) => (row === 'c' ? 4_000 : 60_000);
        await onAir('c');
        await studio();
        engine.prepareMs = prepareMs;
        // L is refused, and d comes a second later.
        await until(() => aether.__forkTestHooks.state().currentKey === 'd');
        await pass(after);
        void aether.casparPlayoutService.cutToLive!();
        await pass(6000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
    });
}

describe('the way back from the Live button while Aether brings a row back to a new engine', () => {
    for (const gap of [0, 50, 500, 1000, 1500, 2000]) it(`${gap} ms after the engine started: the row that was on air comes`, async () => {
        await onAir('a');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        engine.crash();
        engine.isDown = false;
        aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(gap);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(8000);
        expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'a', live: '', row: 'a' });
    });
});

for (const openMs of [100, 200, 300]) for (const gap of [20, 60, 90]) it(`the source of the Live button is refused after ${openMs} ms, and it was pressed again ${gap} ms after a take that is not there: the rundown waits for the way back`, async () => {
    engine.missingRow = 'd';
    engine.clipMs = (row) => (row === 'a' ? 12_000 : 60_000);
    await onAir('a');
    await studio();
    await pass(engine.endsAt - Date.now() - openMs - 150);
    Object.assign(engine, { refusedLive: 'STUDIO', liveMs: openMs });
    const isRefused = aether.casparPlayoutService.cutToLive!().then(() => false, () => true);
    void isRefused.then(() => { engine.refusedLive = ''; });
    await pass(30);
    take('d');
    await pass(gap);
    void aether.casparPlayoutService.cutToLive!();
    await pass(8000);
    expect(await isRefused).toBe(true);
    expect([engine.live, engine.onAir, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', '', true]);
    void aether.casparPlayoutService.returnFromLive!();
    await pass(4000);
    expect(now(), engine.log.join(', ')).toMatchObject(right('b'));
});

describe('the way back from the Live button after more than one thing went wrong', () => {
    /** The clip c ends under the button, 300 ms after a take of d that is not there. */
    const failed = async (hasFallback: boolean) => {
        Object.assign(engine, { hasFallback, missingRow: 'd' });
        engine.clipMs = (row) => (row === 'c' ? 4_000 : 60_000);
        await onAir('c');
        await studio();
        void aether.casparPlayoutService.cutToLive!();
        await pass(engine.endsAt - Date.now() - 300);
        take('d');
        await pass(2000);
    };
    const back = async () => {
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(4000);
    };
    for (const hasFallback of [false, true]) {
        it(`the row that ended is deleted${hasFallback ? ', with a fallback' : ''}: on from the row that failed`, async () => {
            await failed(hasFallback);
            edited = ROWS().filter((row) => row.id !== 'c');
            await aether.casparPlayoutService.refreshQueue!(edited as any);
            await back();
            expect(now(), engine.log.join(', ')).toMatchObject(right('e'));
        });
        for (const id of ['a', 'g']) it(`a second take, of ${id}, fails too${hasFallback ? ', with a fallback' : ''}: on from the row that ended`, async () => {
            await failed(hasFallback);
            engine.missingRow = id;
            take(id);
            await pass(3000);
            await back();
            expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        });
    }
    it('a row was on air in between and stalled: the old one is forgotten', async () => {
        await failed(true);
        take('f');
        await pass(3000);
        expect(engine.onAir).toBe('f');
        engine.waiting = [];
        engine.put('fallback');
        engine.report('onair', 'fallback', 'stall');
        await pass(1000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        engine.missingRow = 'a';
        take('a');
        await pass(3000);
        await back();
        expect(aether.__forkTestHooks.state().currentKey, engine.log.join(', ')).not.toBe('L');
        expect(engine.live, engine.log.join(', ')).toBe('');
    });
});

it('a clip whose first frame comes after the Live button was pressed again: the button is as its source', async () => {
    await onAir('a');
    await studio();
    void aether.casparPlayoutService.cutToLive!();
    await pass(1000);
    engine.startMs = 1200;
    take('f');
    await pass(50);
    void aether.casparPlayoutService.cutToLive!();
    await pass(6000);
    expect([engine.onAir, engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['f', '', false]);
});

describe('a take that fails right after a STOP', () => {
    beforeEach(() => {
        engine.missingRow = 'd';
        engine.refusedLive = 'DECKLINK N';
    });
    for (const before of ['a', 'c', 'M']) for (const failed of ['d', 'N']) for (const wayMs of [12, 40]) for (const gap of [0, 20, 60, 150, 400]) {
        it(`${before} on air, ${failed} ${gap} ms after it, way ${wayMs}: nothing comes by itself`, async () => {
            engine.wayMs = wayMs;
            await onAir(before);
            press('STOP');
            await pass(gap);
            take(failed);
            await pass(6000);
            expect(engine.live + engine.picture, engine.log.join(', ')).toBe('');
        });
    }
    for (const failed of ['d', 'N']) for (const [first, second] of [[300, 300], [300, 900], [900, 300]] as const) {
        it(`over a live row whose input is still opening, ${failed}, ${first} and ${second} ms: nothing comes by itself`, async () => {
            await onAir('a');
            engine.liveMs = 1500;
            take('L');
            await pass(first);
            press('STOP');
            await pass(second);
            take(failed);
            await pass(9000);
            expect(engine.live + engine.picture, engine.log.join(', ')).toBe('');
        });
    }
    for (const other of ['', 'N']) it(`later, and the report of the first take was lost${other && ', and a take failed over it'}: the rundown goes on`, async () => {
        const first = other ? 'c' : 'a';
        engine.lost = [first];
        engine.clipMs = (id) => ('abc'.includes(id) ? 8_000 : 60_000);
        await onAir('e');
        press('STOP');
        await pass(1500);
        take(first);
        await pass(2000);
        if (other) {
            take(other);
            await pass(2500);
        }
        while (engine.picture !== 'c') await pass(500);
        await pass(engine.endsAt - Date.now() + 30);
        take('d');
        await pass(5000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
    });
});

describe('a take while Aether looks for a row that plays', () => {
    for (const by of ['play', 'take'] as const) for (const wait of [1100, 1300, 1600, 2500]) for (const gap of [0, 5, 20]) {
        it(`${by} after ${wait} ms, the Live button ${gap} ms later, and back: the row that was taken`, async () => {
            engine.missingRow = 'f';
            engine.refusedLive = 'DECKLINK N';
            await onAir('L');
            await studio();
            take('N');
            await pass(wait);
            if (by === 'play') take('a');
            else {
                const { useRundownStore } = await import('../../stores/rundown');
                useRundownStore().selectedItemId = 'a';
                aether.casparPlayoutService.take!().catch(() => {});
            }
            await pass(gap);
            aether.casparPlayoutService.cutToLive!().catch(() => {});
            await pass(3000);
            aether.casparPlayoutService.returnFromLive!().catch(() => {});
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
        });
    }
});

describe('a live source that is refused after a clip, with a fallback', () => {
    /** Until the end: what is seen with a rating that is not its own. */
    const watch = async (ms: number) => {
        let wrong = 0;
        for (let t = 0; t < ms; t += 10) {
            await pass(10);
            if (engine.onAir === 'fallback' && !engine.live && engine.badge !== 'none') wrong += 10;
        }
        return wrong;
    };
    beforeEach(() => {
        engine.hasFallback = true;
        engine.refusedLive = 'DECKLINK L';
        engine.clipMs = (id) => (id === 'c' ? 5_000 : 60_000);
    });
    /** c, then the live row L, then the rest. */
    const rows = (...rest: any[]) => [row('c', '8'), live('L', '18'), ...rest];
    const playFirst = async (items: any[]) => {
        await connected();
        aether.casparPlayoutService.play(items, 0).catch(() => {});
        await pass(4500);
        expect(engine.badge).toBe('8');
    };
    for (const liveMs of [0, 400, 3000]) {
        it(`its rating is not left on the fallback, answer after ${liveMs} ms`, async () => {
            engine.liveMs = liveMs;
            await playFirst(rows(row('d', 'k'), row('e', '16')));
            expect(await watch(liveMs + 1400), engine.log.join(', ')).toBeLessThanOrEqual(150);
            await pass(2000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
        });
    }
    it('nor when the fallback is reported late, and the source takes long', async () => {
        engine.liveMs = 3000;
        await playFirst(rows(row('d', 'k'), row('e', '16')));
        const report = engine.tell;
        engine.tell = (event) => { if (event.tag === 'fallback') setTimeout(() => report(event), 100); else report(event); };
        expect(await watch(4400), engine.log.join(', ')).toBeLessThanOrEqual(150);
    });
    for (const by of ['itself', 'a take']) it(`up by ${by}, and its rating cannot be drawn: it stays on air for its time, and the operator is told`, async () => {
        engine.refusedLive = '';
        const items = rows(live('M', '12'), row('f', '18'));
        await playFirst(items);
        const { frontendFaults } = await import('../../lib/frontendFaults');
        const service = aether.casparPlayoutService;
        const draw = service.applyComplianceForItem!.bind(service);
        const drawing = vi.spyOn(service, 'applyComplianceForItem').mockImplementation(async (item: any) => {
            if (engine.live && item.id === 'L') throw new Error('no answer');
            return draw(item);
        });
        engine.refusesLiveLines = (lines) => lines.some(({ kind }) => kind !== 'command');
        if (by === 'a take') {
            // f still waits for its first frame when the source goes up, so the rating is drawn again.
            engine.stuckRow = 'f';
            service.play(items, 3).catch(() => {});
            await pass(200);
            service.play(items, 1).catch(() => {});
        }
        await pass(4000);
        drawing.mockRestore();
        expect(now(), engine.log.join(', ')).toMatchObject({ live: 'DECKLINK L', row: 'L' });
        expect(aether.currentCasparDurationMs.value).toBe(600_000);
        expect(frontendFaults.value.map((fault) => fault.message).join()).toContain('The rating of the live row');
        await pass(300_000);
        expect(now(), engine.log.join(', ')).toMatchObject({ live: 'DECKLINK L', row: 'L' });
        // Its ten minutes end, and the next row follows.
        await pass(302_000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
    });
    it('the last row, and it opens slowly: the rundown is not over', async () => {
        engine.refusedLive = '';
        engine.liveMs = 1000;
        const advanced: Array<string | null> = [];
        await playFirst(rows());
        aether.casparPlayoutService.onAdvance((id) => advanced.push(id));
        // The row is claimed before the fallback is reported.
        engine.eventMs = () => 5;
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        expect(advanced).not.toContain(null);
    });
    it('nor when the rows behind it are not there either, and the rundown halts', async () => {
        await playFirst(rows(live('L2', '18'), live('L3', '18')).map((item) => (item.type === 'live' ? { ...item, path: 'DECKLINK L' } : item)));
        await watch(6000);
        expect(await watch(30_000), engine.log.join(', ')).toBe(0);
        const { fallbackHealth } = await import('../../lib/fallbackHealth');
        expect(fallbackHealth.onAir).not.toBeNull();
    });
    it('nor when it was up before, and is refused on the way back from the Live button', async () => {
        engine.refusedLive = '';
        await playFirst(rows(row('d', 'k')));
        await studio();
        await pass(3000);
        expect(now()).toMatchObject({ live: 'DECKLINK L', clip: 'fallback', badge: '18' });
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        engine.refusedLive = 'DECKLINK L';
        void aether.casparPlayoutService.returnFromLive!();
        await pass(1000);
        expect(await watch(1000), engine.log.join(', ')).toBe(0);
    });
    for (const liveMs of [0, 400, 3000]) it(`one that opens after ${liveMs} ms has its rating`, async () => {
        engine.refusedLive = '';
        engine.liveMs = liveMs;
        await playFirst(rows(row('d', 'k')));
        await pass(liveMs + 1500);
        expect(now(), engine.log.join(', ')).toMatchObject({ live: 'DECKLINK L', badge: '18', row: 'L' });
        const { fallbackHealth } = await import('../../lib/fallbackHealth');
        expect(fallbackHealth.onAir).toBeNull();
    });
});

describe('a live source after a take that did not start, or did not say so', () => {
    const up = async (show: () => void) => {
        engine.log = [];
        const at = Date.now();
        let black = 0;
        show();
        while (!engine.live && Date.now() - at < 5000) {
            await pass(10);
            if (!engine.live && !engine.onAir) black += 10;
        }
        const after = Date.now() - at;
        return { after, black };
    };
    const sources = {
        'a live row': () => take('L'),
        'the Live button': () => { void aether.casparPlayoutService.cutToLive!(); },
    };
    for (const [name, show] of Object.entries(sources)) {
        it(`${name}, when the engine went on with the fallback`, async () => {
            engine.hasFallback = true;
            engine.stuckRow = 'c';
            engine.liveMs = 400;
            await onAir('a');
            await studio();
            take('c');
            await pass(10_000);
            expect(engine.onAir).toBe('fallback');
            const { after, black } = await up(show);
            expect(after, engine.log.join(', ')).toBeLessThan(600);
            expect(black, engine.log.join(', ')).toBe(0);
            expect(engine.onAir).toBe('fallback');
        });
        it(`${name}, when the engine went on with the next clip`, async () => {
            engine.stuckRow = 'b';
            engine.liveMs = 400;
            await onAir('a');
            await studio();
            take('b');
            await pass(10_000);
            expect(engine.onAir).toBe('c');
            const { after, black } = await up(show);
            expect(after, engine.log.join(', ')).toBeLessThan(600);
            expect(black, engine.log.join(', ')).toBe(0);
        });
        for (const gap of [120, 20_000]) it(`${name}, ${gap} ms after a take whose report is lost: the clip stays under it`, async () => {
            engine.lost = ['d'];
            engine.liveMs = 400;
            await onAir('a');
            await studio();
            take('d');
            await pass(gap);
            const { after, black } = await up(show);
            expect(after, engine.log.join(', ')).toBeLessThan(800);
            expect(black, engine.log.join(', ')).toBe(0);
            await pass(3000);
            expect(engine.onAir).toBe('d');
        });
    }
    it('a clip that does not start is no reason for black while the source opens', async () => {
        engine.stuckRow = 'd';
        engine.liveMs = 3000;
        await onAir('a');
        take('d');
        await pass(300);
        take('L');
        let black = 0;
        while (!engine.live) {
            await pass(10);
            if (!engine.live && !engine.picture) black += 10;
        }
        expect(black, engine.log.join(', ')).toBe(0);
        await pass(1000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
    });
    it('a clip that starts while the source opens does not leave its rating', async () => {
        engine.startMs = 1500;
        engine.liveMs = 1500;
        await onAir('a');
        take('d');
        await pass(300);
        take('L');
        await pass(5000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
    });
    it('a take that still waits is taken off', async () => {
        engine.stuckRow = 'd';
        engine.stallMs = 60_000;
        await onAir('a');
        take('d');
        await pass(300);
        take('L');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject({ ...right('L'), clip: '' });
    });
    it('the late report of the clip does not hide the live source from the next take', async () => {
        await onAir('M');
        engine.eventMs = () => 700;
        take('d');
        await pass(300);
        take('L');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        take('a');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('a'));
    });
});

it('stock engine: a clip after the Live button and a live row takes that off', async () => {
    await onAir('a');
    await studio();
    aether.engineMode.value = 'stock';
    void aether.casparPlayoutService.cutToLive!();
    await pass(1000);
    take('L');
    await pass(1000);
    engine.log = [];
    take('d');
    await pass(3000);
    expect(engine.log.join(', ')).toContain('CLEAR 1-20');
    expect(engine.live).toBe('');
});
it('stock engine: the Live button does not wait for a take', async () => {
    await onAir('a');
    await studio();
    aether.engineMode.value = 'stock';
    take('d');
    await pass(100);
    void aether.casparPlayoutService.cutToLive!();
    await pass(100);
    expect(engine.live, engine.log.join(', ')).toBe('STUDIO');
});

describe('the Live button', () => {
    beforeEach(async () => {
        await onAir('a');
        await studio();
    });
    for (const gap of [0, 10, 20, 40, 60, 90]) it(`${gap} ms after a take over a live row`, async () => {
        take('L');
        await pass(2000);
        take('d');
        await pass(gap);
        void aether.casparPlayoutService.cutToLive!();
        await pass(3000);
        expect(engine.live, engine.log.join(', ')).toBe('STUDIO');
    });
    it('over a live row, and back: the live row, to the end it had', async () => {
        take('M');
        await pass(300_000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(100_000);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(1000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
        expect(aether.isLiveActive.value).toBe(false);
        await pass(197_000);
        expect(now()).toMatchObject(right('M'));
        await pass(6000);
        // M has 10 minutes.
        expect(now(), engine.log.join(', ')).toMatchObject(right('N'));
    });
    describe('over a live row, and back', () => {
        /** M has 10 minutes. */
        const underButton = async (ms: number) => {
            take('M');
            await pass(2000);
            void aether.casparPlayoutService.cutToLive!();
            await pass(ms);
        };
        it('its row ends meanwhile: the next one follows', async () => {
            await underButton(601_000);
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('N'));
            expect(aether.isLiveActive.value).toBe(false);
        });
        for (const early of [40, 20, 10, 0, -10, -20, -40]) it(`${early} ms before its row ends`, async () => {
            take('M');
            // From the start of the row, not from the click.
            while (!engine.live) await pass(1);
            const startedAt = aether.playStartTime.value;
            void aether.casparPlayoutService.cutToLive!();
            await pass(startedAt + 600_000 - early - Date.now());
            if (aether.isLiveActive.value) void aether.casparPlayoutService.returnFromLive!();
            await pass(4000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('N'));
            expect(aether.isLiveActive.value).toBe(false);
            take('f');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
        });
        for (const gap of [0, 5, 10, 15, 25, 40, 90]) for (const key of ['STOP', 'd', 'L'] as const) it(`${key} ${gap} ms into the way back`, async () => {
            engine.liveMs = 30;
            await underButton(1000);
            void aether.casparPlayoutService.returnFromLive!();
            await pass(gap);
            press(key);
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(key === 'STOP' ? { clip: '', live: '', row: null } : right(key));
            expect(aether.isLiveActive.value).toBe(false);
        });
    });
    it('over a live row, and its source is refused: the live row comes back', async () => {
        take('M');
        await pass(2000);
        engine.refusedLive = 'STUDIO';
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
        expect(aether.isLiveActive.value).toBe(false);
    });
    it('and a live row: the button is off', async () => {
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        take('L');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
        expect(aether.isLiveActive.value).toBe(false);
    });
    for (const from of ['a', 'M'] as const) for (const up of [1000, 5000]) it(`on air for ${up} ms over ${from}: the next clip takes its source off`, async () => {
        take(from);
        await pass(2000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(up);
        expect(engine.live).toBe('STUDIO');
        take('d');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
        expect(aether.isLiveActive.value).toBe(false);
    });
    for (const gap of [0, 5, 10, 15, 25, 40, 90]) {
        it(`and a take ${gap} ms later`, async () => {
            void aether.casparPlayoutService.cutToLive!();
            await pass(gap);
            take('d');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
        });
        it(`and STOP ${gap} ms later`, async () => {
            void aether.casparPlayoutService.cutToLive!();
            await pass(gap);
            void aether.casparPlayoutService.stop();
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject({ clip: '', live: '', row: null });
        });
        it(`${gap} ms after a take`, async () => {
            take('d');
            await pass(gap);
            void aether.casparPlayoutService.cutToLive!();
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject({ ...right('d'), live: 'STUDIO', badge: '' });
        });
    }
    it('over a clip and back: the clip and its queue go on', async () => {
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        expect(now()).toMatchObject({ ...right('a'), live: 'STUDIO', badge: '' });
        void aether.casparPlayoutService.returnFromLive!();
        await pass(1000);
        expect(now()).toMatchObject(right('a'));
    });
});

describe('a take while the engine is away', () => {
    for (const seen of ['nothing', 'its process', 'its new instance'] as const) for (const back of [300, 900]) {
        it(`goes out when it is back after ${back} ms (Aether saw ${seen})`, async () => {
            await onAir('a');
            engine.crash();
            if (seen === 'its process') aether.casparPlayoutService.handleProcessStateEvent!({ state: 'crashed', exitCode: 1 } as any);
            aether.isCasparConnected.value = false;
            await pass(100);
            take('d');
            await pass(back);
            engine.isDown = false;
            if (seen === 'its new instance') aether.__forkTestHooks.engineInstanceChanged('test');
            await pass(8000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
            expect(engine.log.filter((line) => line === 'PLAY 1-10')).toHaveLength(1);
        });
    }
    for (const back of [2_000, 20_000, 60_000]) for (const taken of ['d', 'L'] as const) {
        it(`${taken} comes, from its start, when the engine is back after ${back} ms`, async () => {
            await onAir('a');
            engine.crash();
            aether.casparPlayoutService.handleProcessStateEvent!({ state: 'crashed', exitCode: 1 } as any);
            aether.isCasparConnected.value = false;
            await pass(100);
            take(taken);
            await pass(back);
            engine.isDown = false;
            // The tries come 15 s apart.
            await pass(25_000);
            expect(now(), engine.log.join(', ')).toMatchObject(right(taken));
        });
    }
});

describe('the clock of the engine is set while a row is on air', () => {
    for (const clockMs of [-3_600_000, -5000, -200, 200, 5000]) for (const taken of ['a', 'b', 'd'] as const) {
        it(`by ${clockMs} ms: a take of ${taken}, and the next cut of the engine`, async () => {
            await onAir('a');
            engine.clockMs = clockMs;
            engine.clipMs = (id) => (id === taken ? 8_000 : 60_000);
            take(taken);
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right(taken));
            expect(aether.isCasparPlaying.value).toBe(true);
            expect(aether.currentCasparDurationMs.value).toBe(60_000);
            await pass(8000);
            expect(now(), engine.log.join(', ')).toMatchObject(right(BEHIND[taken]!.split(',')[0]!));
        });
        it(`by ${clockMs} ms, and the report of the take is lost: the next cut of the engine counts`, async () => {
            await onAir('a');
            engine.clockMs = clockMs;
            engine.lost = [taken];
            engine.clipMs = (id) => (id === taken ? 8_000 : 60_000);
            take(taken);
            await pass(12_000);
            expect(now(), engine.log.join(', ')).toMatchObject(right(BEHIND[taken]!.split(',')[0]!));
        });
    }
});

describe('a report of the engine from before the take', () => {
    for (const taken of ['a', 'b', 'e'] as const) for (const late of [100, 200, 350, 600]) {
        it(`the cut to b, told ${late} ms late, after a take of ${taken}`, async () => {
            let isFirst = true;
            engine.clipMs = (id) => {
                if (id !== 'a' || !isFirst) return 60_000;
                isFirst = false;
                return 5_000;
            };
            await onAir('a');
            engine.eventMs = () => late;
            const seen: Array<string | null> = [];
            aether.casparPlayoutService.onAdvance((id) => seen.push(id));
            while (engine.onAir === 'a') await pass(1);
            await pass(5);
            take(taken);
            await pass(4000);
            expect(now(), engine.log.join(', ')).toMatchObject(right(taken));
            expect(new Set(seen)).toEqual(new Set([taken]));
        });
    }
});

describe('the badge of the clip under the Live button', () => {
    const cut = () => { aether.casparPlayoutService.cutToLive!().catch(() => {}); };
    const back = () => { aether.casparPlayoutService.returnFromLive!().catch(() => {}); };
    /** One page for everything is what an Aether finds that has not drawn yet. The first take loads two. */
    for (const mode of ['a page for each', 'one page for everything']) describe(mode, () => {
        beforeEach(async () => {
            await onAir('a');
            await studio();
            engine.hidesItself = false;
            // A STOP gives the logo a page of its own.
            if (mode === 'a page for each') { void aether.casparPlayoutService.stop(); await pass(3000); take('a'); await pass(2000); }
            engine.longestBare = 0;
            expect(engine.badge).toBe(rating('a'));
        });
        /** The page of the logo hides the show tag; one page for everything hides it with the badge. */
        const isTagOff = () => engine.hidesTag || engine.hidesItself;
        const isBadgeOff = () => !engine.opacity || engine.hidesItself;
        afterEach(async () => {
            if (engine.refusesTag) return;
            await pass(3000);
            expect(isTagOff(), 'the show tag goes and comes back with the badge').toBe(isBadgeOff());
        });
        describe('the row after a live row comes by itself as the button is pressed: neither its sound nor its badge stays under the source', () => {
            // `startMs`: the clip shows its first frame after the source does.
            it.each([80, 200, 400, 900].flatMap((startMs) => [0, 150].map((liveMs) => [startMs, liveMs] as const)))('its clip starts in %i ms, the source opens in %i ms', async (startMs, liveMs) => {
                const wrong: string[] = [];
                await edit((rows) => rows.map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
                engine.random = seeded(startMs + liveMs);
                for (let when = -260; when <= 200; when += 4) {
                    Object.assign(engine, { startMs: 80, liveMs: 0, log: [] });
                    take('L');
                    await pass(5000 + when);
                    Object.assign(engine, { startMs, liveMs });
                    cut();
                    await pass(5000);
                    if (engine.live !== 'STUDIO' || !aether.isLiveActive.value || engine.volume || !isBadgeOff()) wrong.push(`${when} ms: on air ${engine.live || engine.onAir}, volume ${engine.volume}, badge ${isBadgeOff() ? 'off' : engine.badge}`);
                    back();
                    await pass(2000);
                    if (engine.live || !engine.volume || isBadgeOff() || engine.badge !== rating(engine.onAir)) wrong.push(`${when} ms, after Return: ${engine.live || engine.onAir}, volume ${engine.volume}, badge ${isBadgeOff() ? 'off' : engine.badge}`);
                    take('a');
                    await pass(2000);
                }
                expect(wrong).toEqual([]);
            }, 60_000);
        });
        it('the show tag goes with the first frame of the source, and is back with the badge', async () => {
            engine.liveStartMs = 700;
            cut();
            await pass(600);
            expect(isTagOff()).toBe(false);
            await pass(300);
            expect([isTagOff(), isBadgeOff()]).toEqual([true, true]);
            back();
            await pass(300);
            expect([engine.live, isTagOff(), isBadgeOff()]).toEqual(['', false, false]);
        });
        it('the page of the logo takes no order: the badge, the sound and the way back do not wait', async () => {
            engine.refusesTag = true;
            cut();
            await pass(1000);
            expect([engine.live, engine.badge, engine.volume]).toEqual(['STUDIO', '', 0]);
            back();
            await pass(200);
            expect([engine.live, engine.badge, engine.volume, engine.longestBare]).toEqual(['', rating('a'), 1, 0]);
        });
        it('the page of the logo takes the order late: the show tag is back all the same', async () => {
            cut();
            await pass(1000);
            engine.refusesTag = true;
            back();
            await pass(1500);
            engine.refusesTag = false;
            await pass(1500);
            expect([engine.live, isTagOff()]).toEqual(['', false]);
        });
        it.each([0, 300, 2000])('an engine that holds the order for the show tag %i ms does not hold the way back', async (ms) => {
            cut();
            await pass(1000);
            engine.tagHoldMs = ms;
            back();
            await pass(250);
            expect(engine.live).toBe('');
            await pass(2 * ms + 1000);
            expect(isTagOff()).toBe(false);
        });
        it('nor the badge, which goes with the first frame of the source', async () => {
            Object.assign(engine, { sendsLinesApart: true, tagHoldMs: 2000, liveStartMs: 250 });
            cut();
            await pass(400);
            expect([engine.isLiveSeen, engine.volume, isBadgeOff()]).toEqual([true, 0, true]);
            await pass(3000);
            expect(isTagOff()).toBe(true);
        });
        it.each([
            ['the templates are loaded again', () => aether.casparPlayoutService.reloadComplianceTemplate!()],
            ['the page of the logo was lost, and is loaded again', () => {
                engine.losesLogoPage = true;
                return aether.casparPlayoutService.applyComplianceForItem!(ROWS().find((item) => item.id === 'a') as any);
            }],
        ])('%s under it: still without the show tag, which is back with the badge', async (_, load) => {
            cut();
            await pass(1000);
            void load();
            await pass(2500);
            // One page keeps the badge and the tag then, until the way back: as before.
            if (mode === 'a page for each') expect([engine.live, engine.hasLogoPage, isTagOff(), isBadgeOff()]).toEqual(['STUDIO', true, true, true]);
            back();
            await pass(1500);
            expect([engine.live, isTagOff(), isBadgeOff()]).toEqual(['', false, false]);
        });
        it.each([300, 1500, 2500, 4500, 8000])('no answers for %i ms from the way back on: Aether finds the engine again, with its row', async (ms) => {
            cut();
            await pass(1000);
            engine.isDown = true;
            back();
            await pass(ms);
            engine.isDown = false;
            await pass(40_000);
            expect([aether.isCasparConnected.value, aether.isCasparPlaying.value, engine.onAir]).toEqual([true, true, 'a']);
            expect(aether.engineRecovery.value.phase).not.toBe('outage');
            expect(isTagOff()).toBe(isBadgeOff());
        });
        it('a live row over the button has its show tag', async () => {
            cut();
            await pass(1000);
            take('L');
            await pass(3000);
            expect([engine.live, isTagOff()]).toEqual(['DECKLINK L', false]);
        });
        const rating = (id: string) => ROWS().find((item) => item.id === id).complianceRating;

        it('goes with the first frame of the source, and is there before the clip is seen again', async () => {
            engine.liveStartMs = 700;
            cut();
            await pass(600);
            expect([engine.live, engine.badge]).toEqual(['STUDIO', rating('a')]);
            await pass(300);
            expect([engine.badge, engine.hidesItself, engine.opacity]).toEqual(['', mode !== 'a page for each', mode === 'a page for each' ? 0 : 1]);
            back();
            await pass(1000);
            expect([engine.live, engine.badge, engine.longestBare]).toEqual(['', rating('a'), 0]);
        });
        it('a source that never opens changes nothing', async () => {
            engine.liveStartMs = 1e9;
            cut();
            await pass(5000);
            expect(engine.badge).toBe(rating('a'));
        });
        it('a clip that changes under it shows no badge, and has its own on the way back', async () => {
            cut();
            await pass(1000);
            engine.endsAt = 0;
            (engine as any).end(engine.foreground);
            const next = engine.onAir;
            expect(next).not.toBe('a');
            for (let i = 0; i < 40; i++) { await pass(50); expect(engine.badge).toBe(''); }
            back();
            await pass(1000);
            expect([engine.onAir, engine.badge, engine.longestBare]).toEqual([next, rating(next), 0]);
        });
        it.each(['b', 'L'])('a take of %s over it brings its own', async (row) => {
            cut();
            await pass(1000);
            take(row);
            await pass(3000);
            expect([engine.live, engine.badge, engine.longestBare]).toEqual([row === 'L' ? 'DECKLINK L' : '', rating(row), 0]);
        });
        it('the source goes away by itself: the badge is back at once', async () => {
            cut();
            await pass(1000);
            engine.dropLive();
            await pass(120);
            expect(engine.badge).toBe(rating('a'));
            expect(engine.longestBare).toBeLessThanOrEqual(SILENCE_MS + 60);
        });
        it.each([0, 100, 450])('Return, the source goes by itself, and Live again: that source stays (the badge answers after %i ms)', async (answerMs) => {
            for (let gap = 0; gap <= 500; gap += 10) {
                engine.badgeAnswerMs = 0;
                take('a');
                await pass(2000);
                cut();
                await pass(1000);
                engine.badgeAnswerMs = answerMs;
                back();
                await pass(5);
                engine.dropLive();
                await pass(gap);
                cut();
                await pass(2000);
                expect([engine.live, aether.isLiveActive.value, engine.badge], `${gap} ms`).toEqual(['STUDIO', true, '']);
                back();
                await pass(2000);
                expect([engine.live, engine.badge], `${gap} ms`).toEqual(['', rating('a')]);
            }
        });
        it('refused: it is asked for until the engine says yes', async () => {
            let isRefused = true;
            engine.refusesSound = () => isRefused;
            cut();
            await pass(1000);
            back();
            await pass(2000);
            isRefused = false;
            await pass(600);
            expect(engine.badge).toBe(rating('a'));
        });
        it('an Aether that opens again after the source has gone', async () => {
            cut();
            await pass(1000);
            aether.isCasparConnected.value = false;
            engine.tellLeft = () => {};
            engine.dropLive();
            await connected();
            await pass(1000);
            expect(engine.badge).toBe(rating('a'));
        });
        it('STOP under it, and a take', async () => {
            cut();
            await pass(1000);
            void aether.casparPlayoutService.stop();
            await pass(20);
            take('b');
            await pass(3000);
            expect([engine.live, engine.badge]).toEqual(['', rating('b')]);
        });
    });
});

describe('a live row has its rating from the first frame of its source', () => {
    const rating = (id: string) => (edited ?? ROWS()).find((item) => item.id === id)?.complianceRating.replace('none', '') ?? '';
    const badge = () => engine.badge.replace('none', '');
    const seen = () => engine.liveSeen || engine.onAir;
    /** For how long, at most, what is seen had not its own rating, by what was seen. */
    const wrongFor = async (ms: number) => {
        const longest: Record<string, number> = {};
        let since = 0, last = '';
        for (let at = 0; at < ms; at += 5) {
            const isOne = badge() === rating(seen());
            since = isOne ? 0 : seen() === last ? since + 5 : 5;
            last = seen();
            if (since) longest[seen()] = Math.max(longest[seen()] ?? 0, since);
            await pass(5);
        }
        return longest;
    };
    /** One command to the engine and back, and the question which clip is there. */
    const MOMENT = 60;
    const isRight = async (ms: number, live = 0) => {
        const wrong = await wrongFor(ms);
        // The badge over the source of the button, on its way back, has tests of its own.
        for (const [what, time] of Object.entries(wrong)) if (what !== 'STUDIO') expect(time, `${what} for ${time} ms: ${engine.log.join(', ')}`).toBeLessThanOrEqual(/[LM]/.test(what) ? live : MOMENT);
    };
    beforeEach(async () => {
        await onAir('a');
        await studio();
        await pass(1000);
    });

    it.each([40, 200, 1000, 3000])('a source that opens after %i ms', async (ms) => {
        engine.liveStartMs = ms;
        take('L');
        await isRight(ms + 5000);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
    it('one that never opens: the clip keeps its own', async () => {
        engine.liveStartMs = 1e9;
        take('L');
        await isRight(8000);
        expect([seen(), badge()]).toEqual(['a', '16']);
    });
    it('and none when that clip ends meanwhile, but its own when the source opens then', async () => {
        engine.hasFallback = true;
        engine.liveStartMs = 90_000;
        take('L');
        await pass(1000);
        const wrong = await wrongFor(70_000);
        expect([seen(), badge()]).toEqual(['fallback', '']);
        expect(wrong.fallback).toBeLessThanOrEqual(200);
        await isRight(30_000);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
    it.each([0, 20, 40, 60, 80, 100, 150])('the clip under it ends %i ms before its first frame', async (gap) => {
        engine.hasFallback = true;
        engine.liveStartMs = engine.endsAt - Date.now() + gap;
        take('L');
        await pass(engine.liveStartMs - 500);
        await wrongFor(3000);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
    it.each([200, 1000, 3000])('a live row over a live row, after %i ms', async (ms) => {
        take('L');
        await pass(2000);
        engine.liveStartMs = ms;
        take('M');
        await isRight(ms + 3000);
        expect([seen(), badge()]).toEqual(['M', rating('M')]);
    });
    it('the button over it, and Return', async () => {
        take('L');
        await pass(2000);
        engine.liveStartMs = 1000;
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(3000);
        expect([engine.liveSeen, badge()]).toEqual(['STUDIO', '']);
        aether.casparPlayoutService.returnFromLive!().catch(() => {});
        await isRight(4000);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
    it('a row without a rating', async () => {
        await edit((rows) => rows.map((item) => item.id === 'L' ? { ...item, complianceRating: 'none' } : item));
        engine.liveStartMs = 1000;
        take('L');
        await pass(500);
        expect([seen(), badge()]).toEqual(['a', '16']);
        await pass(1500);
        expect([seen(), badge()]).toEqual(['L', '']);
    });
    it.each([0, 20, 100, 500, 990])('a take, or STOP, %i ms after it', async (gap) => {
        engine.liveStartMs = 1000;
        take('L');
        await pass(gap);
        take('b');
        await pass(3000);
        expect([seen(), badge()]).toEqual(['b', rating('b')]);
        take('L');
        await pass(gap);
        press('STOP');
        await pass(3000);
        expect([seen(), badge()]).toEqual(['', '']);
    });
    it.each([
        ['is refused', () => { engine.refusesLiveLines = () => true; }],
        ['gets no answer, and did not run', () => { let left = 3; engine.refusesLiveLines = () => left-- > 0; }],
        ['is taken, and its page does not draw', () => { engine.losesLiveBadge = () => true; }],
    ])('the line for the first frame %s: it is there all the same', async (_, fault) => {
        // After a STOP the logo has a page of its own.
        press('STOP');
        await pass(3000);
        take('a');
        await pass(2000);
        fault();
        engine.liveStartMs = 1000;
        take('L');
        await pass(1000);
        // The next look, at most.
        await wrongFor(2100);
        await isRight(4000);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
    it.each([500, 2500])('a new engine %i ms after it: the row comes back with it', async (gap) => {
        engine.liveStartMs = 2000;
        take('L');
        await pass(gap);
        engine.crash();
        aether.casparPlayoutService.handleProcessStateEvent!({ state: 'crashed', exitCode: 1 } as any);
        aether.isCasparConnected.value = false;
        await pass(500);
        engine.isDown = false;
        aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(60_000);
        expect([seen(), badge()], engine.log.join(', ')).toEqual(['L', '18']);
    });
    it.each([0, 20, 500])('the connection is lost %i ms after it, and comes back', async (gap) => {
        engine.liveStartMs = 2000;
        take('L');
        await pass(gap);
        aether.isCasparConnected.value = false;
        await pass(700);
        void aether.casparPlayoutService.connect();
        await pass(20_000);
        expect([seen(), badge()], engine.log.join(', ')).toEqual(['L', '18']);
    });
    it.each([500])('an Aether that opens again %i ms after it', async (gap) => {
        engine.liveStartMs = 2000;
        take('L');
        await pass(gap);
        const { context } = checkpoints.at(-1)!;
        boot = {
            previousHandled: false, crashLoop: false, previousSession: { clean: false },
            previousCheckpoint: { writtenAtMs: Date.now(), onAir: { ...context.onAir, positionMs: 500, paused: false }, graphics: context.graphics },
        };
        aether.isCasparConnected.value = false;
        await open();
        void aether.casparPlayoutService.connect();
        await pass(20_000);
        expect([seen(), badge()], engine.log.join(', ')).toEqual(['L', '18']);
    });
    it('a take before it that has its first frame around the one of the source', async () => {
        for (const start of [0, 40]) for (let ms = 1000; ms <= 1240; ms += 3) {
            take('a');
            await pass(1500);
            Object.assign(engine, { startMs: ms, liveStartMs: start });
            take('b');
            await pass(100);
            take('L');
            await pass(4000);
            expect([seen(), badge()], `${ms} ms, source ${start} ms: ${engine.log.join(', ')}`).toEqual(['L', '18']);
            engine.startMs = 80;
        }
    });
    describe.each(['a page for each', 'one page'])('%s', (pages) => {
        beforeEach(async () => {
            if (pages === 'one page') return;
            // After a STOP the logo has a page of its own.
            press('STOP');
            await pass(3000);
            take('a');
            await pass(2000);
        });
        // The row of the panel is not the one that was taken, and the rundown may not have it yet.
        const correct = () => aether.casparPlayoutService.applyComplianceForItem!({ ...ROWS().find(({ id }) => id === 'L')!, complianceRating: '12' });
        it.each([[40, 0], [40, 30], [40, 500], [40, 1000], [40, 1800], [40, 2500], [1000, 0], [1000, 500], [1000, 980], [1000, 1500], [3000, 2500]])('opens after %i ms, and its rating is corrected after %i ms: the new one stays', async (ms, at) => {
            engine.liveStartMs = ms;
            take('L');
            await pass(200 + at);
            const isOpen = engine.liveSeen === 'L';
            void correct();
            for (let time = 0; time < 12_000; time += 20) {
                if (engine.liveSeen === 'L' && time > (isOpen ? 100 : ms - at)) expect(badge(), `${time} ms after it`).toBe('12');
                if (engine.liveSeen !== 'L') expect(badge(), `${time} ms after it, over the clip`).toBe('16');
                await pass(20);
            }
            expect([seen(), badge()]).toEqual(['L', '12']);
        });
        it.each([[40, 1000], [40, 1800], [1000, 300]])('opens after %i ms, and its rating is cleared after %i ms: it stays off', async (ms, at) => {
            engine.liveStartMs = ms;
            take('L');
            await pass(at);
            void aether.casparPlayoutService.clearCompliance!();
            await pass(12_000);
            expect([seen(), badge()]).toEqual(['L', '']);
        });
        it.each([0, 4, 8, 12, 16, 20, 24, 28, 40, 60])('the clip under it ends %i ms before its first frame, and another take is slow to come', async (gap) => {
            for (const at of [40, 60, 80, 120]) {
                take('a');
                await pass(3000);
                engine.hasFallback = true;
                engine.liveStartMs = engine.endsAt - Date.now() + gap;
                take('L');
                await pass(engine.endsAt - Date.now() + at);
                engine.startMs = 7000;
                take('f');
                await pass(200);
                for (let time = 0; time < 5000; time += 50) {
                    expect([seen(), badge()], `the take after ${at} ms, ${time} ms after it: ${engine.log.join(', ')}`).toEqual(['L', '18']);
                    await pass(50);
                }
                await pass(5000);
                engine.startMs = 80;
            }
        });
        it.each(['corrected', 'cleared'])('the clip under it ends, and its rating is %s then: it stays so', async (what) => {
            for (let gap = 0; gap <= 120; gap += 10) {
                take('a');
                await pass(3000);
                engine.hasFallback = true;
                engine.liveStartMs = 1e6;
                take('L');
                await pass(500);
                engine.liveStartMs = 40;
                take('M');
                await pass(100);
                engine.liveStartMs = engine.endsAt - Date.now() + 1000;
                take('L');
                await pass(engine.endsAt - Date.now() + gap);
                if (what === 'corrected') void correct(); else void aether.casparPlayoutService.clearCompliance!();
                await pass(900 - gap);
                if (what === 'cleared') expect([seen(), badge()], `${gap} ms`).toEqual(['fallback', '']);
                await pass(4000);
                expect([seen(), badge()], `${gap} ms`).toEqual(['L', what === 'corrected' ? '12' : '']);
            }
        });
        describe('while a logo is still being read', () => {
            let logos = 0;
            /** The next reads take so long, and nothing read before will do. */
            const slow = async (ms: number) => {
                engine.svgReadMs = ms;
                const { useSettingsStore } = await import('../../stores/settings');
                const settings = useSettingsStore();
                settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: `asked-${logos += 1}.svg` } } as any);
            };
            const clear = () => { void aether.casparPlayoutService.clearCompliance!(); };
            const as = (complianceRating: string) => void aether.casparPlayoutService.applyComplianceForItem!({ ...ROWS().find(({ id }) => id === 'L')!, complianceRating } as any);
            const deploy = () => listeners.get('caspar://template-deployed')!({ payload: null });
            const reload = () => void aether.casparPlayoutService.reloadComplianceTemplate!();
            // Aether draws the row again by itself: what the operator asked for last counts, not what is drawn.
            describe.each([['Deploy templates', deploy], ['the page loaded again', reload]] as const)('%s while the source opens', (_, again) => {
                it.each([20, 60, 150, 1000].flatMap((read) => [10, 60, 110].map((gap) => [read, gap] as const)))('a logo is read in %i ms, and the rating is corrected %i ms after it', async (read, gap) => {
                    await slow(0);
                    engine.liveStartMs = 5000;
                    for (const isCleared of [false, true]) {
                        engine.svgReadMs = 0;
                        take('L');
                        await until(() => engine.live === 'DECKLINK L');
                        await pass(1000);
                        if (isCleared) clear();
                        await pass(1000);
                        engine.svgReadMs = read;
                        again();
                        await pass(gap);
                        as('8');
                        await pass(12_000);
                        expect([seen(), badge()], isCleared ? 'cleared before' : '').toEqual(['L', '8']);
                        engine.svgReadMs = 0;
                        take('a');
                        await pass(3000);
                    }
                });
                it('a rating that was cleared stays so', async () => {
                    engine.liveStartMs = 5000;
                    take('L');
                    await until(() => engine.live === 'DECKLINK L');
                    await pass(1000);
                    clear();
                    await pass(2000);
                    again();
                    await pass(12_000);
                    expect([seen(), badge()]).toEqual(['L', '']);
                });
            });
            /** What the page of the badge is told while `act` runs: a draw of the same row starts the texts of a page for everything again. */
            const told = async (act: () => Promise<unknown>) => {
                const all: string[] = [], command = engine.command.bind(engine);
                engine.command = ((cmd: string, args: any) => {
                    const lines = [...(args.actions ?? []), ...(cmd.startsWith('caspar_cg_') ? [{ ...args, kind: cmd }] : [])];
                    for (const line of lines) if (line.layer === 32 && line.data && !line.data.logo_only) all.push(`${line.kind} ${line.data.rating}`);
                    return command(cmd, args);
                }) as typeof engine.command;
                try { await act(); } finally { delete (engine as any).command; }
                return all;
            };
            it.each([40, 200, 1000, 3000])('the source opens after %i ms: with one page the badge is sent once', async (opens) => {
                await slow(0);
                engine.liveStartMs = opens;
                const all = await told(async () => { take('L'); await pass(8000); });
                expect([seen(), badge()]).toEqual(['L', '18']);
                expect(all.length, all.join(', ')).toBe(pages === 'one page' ? 1 : 2);
            });
            // The clear is remembered as the badge of the row, also when its page went with it.
            describe('cleared while the source opens', () => {
                const cleared = async (opens: number) => {
                    await slow(0);
                    engine.liveStartMs = opens;
                    take('a');
                    await pass(2500);
                    take('L');
                    await pass(1000);
                    clear();
                };
                it.each([deploy, reload].flatMap((again) => [100, 700, 1500, 1750].map((ms) => [again === deploy ? 'Deploy templates' : 'the page loaded again', ms, again] as const)))('%s %i ms later: not seen for a moment either', async (_, ms, again) => {
                    await cleared(3000);
                    await pass(ms);
                    again();
                    await until(() => seen() === 'L');
                    for (let time = 0; time < 4000; time += 20) {
                        expect([seen(), badge()], `${time} ms after the first frame`).toEqual(['L', '']);
                        await pass(20);
                    }
                });
                it('its source goes: the clip under it has its own again', async () => {
                    await cleared(500);
                    await until(() => seen() === 'L');
                    await pass(300);
                    engine.dropLive();
                    await pass(6000);
                    expect([seen(), badge()]).toEqual(['a', '16']);
                });
                it('then the Live button: the clip between has its own', async () => {
                    await cleared(1e6);
                    await pass(700);
                    engine.liveStartMs = 3000;
                    void aether.casparPlayoutService.cutToLive!();
                    await pass(2000);
                    expect([seen(), badge()]).toEqual(['a', '16']);
                });
            });
            it('one that was cleared is not sent again with the first frame', async () => {
                await slow(0);
                engine.liveStartMs = 3000;
                take('L');
                await pass(1000);
                clear();
                await pass(1000);
                const all = await told(() => pass(6000));
                expect([seen(), badge()]).toEqual(['L', '']);
                if (pages === 'one page') expect(all).toEqual([]);
            });
            // The row is on the screen, and the engine does not have its source yet.
            it.each([100, 150, 200, 300].flatMap((ms) => ['12', ''].map((want) => [want || 'none', ms, want] as const)))('the operator asks for %s, %i ms after the row is on the screen', async (_, ms, want) => {
                await slow(0);
                Object.assign(engine, { liveStartMs: 3000, liveMs: 500 });
                take('a');
                await pass(2500);
                take('L');
                await until(() => now().row === 'L');
                await pass(ms);
                expect(engine.live).toBe('');
                if (want) as(want); else clear();
                await pass(10_000);
                expect([seen(), badge()]).toEqual(['L', want]);
            });
            it(`${Math.max(20, RUNS / 3)} runs: whatever comes between, the last word of the operator is on the row`, async () => {
                const wrong: string[] = [];
                await slow(0);
                for (let seed = Number(process.env.FROM ?? 0); seed < Number(process.env.FROM ?? 0) + Math.max(20, RUNS / 3); seed += 1) {
                    const random = seeded(seed * 7919 + 3);
                    Object.assign(engine, { random, svgReadMs: 0, liveMs: 0, liveStartMs: 200 + random() * 3000 });
                    take('a');
                    await pass(2500);
                    take('L');
                    // Before that the operator still sees, and means, the row before it. Two orders within 100 ms are a known point.
                    await until(() => now().row === 'L');
                    await pass(100 + random() * 400);
                    let want = '18';
                    const steps: string[] = [];
                    for (let n = 1 + Math.floor(random() * 5); n > 0; n -= 1) {
                        const act = pick(random, ['12', '8', 'clear', 'clear', 'deploy', 'reload', 'logo'] as const);
                        if (act === 'clear') { clear(); want = ''; }
                        else if (act === 'deploy') deploy();
                        else if (act === 'reload') reload();
                        else if (act === 'logo') await slow(random() < 0.3 ? 0 : random() * 1200);
                        else { as(act); want = act; }
                        const gap = random() < 0.7 ? random() * 250 : random() * 2500;
                        steps.push(`${act} ${Math.round(gap)}`);
                        await pass(gap);
                    }
                    await pass(9000);
                    if (seen() !== 'L' || badge() !== want) wrong.push(`#${seed} opens in ${Math.round(engine.liveStartMs)}: ${steps.join(', ')}: ${seen()} has ${badge() || 'none'}, wanted ${want || 'none'}`);
                }
                if (process.env.TAKES) process.stdout.write(`\n@r ${pages}: ${wrong.length} wrong of ${Math.max(20, RUNS / 3)}\n${wrong.slice(0, 40).map((l) => `@r ${l}`).join('\n')}\n`);
                expect(wrong.slice(0, 5)).toEqual([]);
            }, 3_000_000);
            describe.each([['read', false], ['cannot be read', true]])('%s', (_, fails) => {
                beforeEach(() => { engine.failsSvg = fails as boolean; engine.liveStartMs = 5000; });
                it.each([0, 20, 40, 100, 200, 290, 310, 600, 1100, 2100])('corrected, or cleared, %i ms after the engine took the source', async (at) => {
                    for (const [act, want] of [[correct, '12'], [clear, '']] as const) {
                        await slow(1000);
                        take('L');
                        await until(() => engine.live === 'DECKLINK L');
                        // Its answer comes back.
                        await pass(12 + at);
                        void act();
                        await pass(12_000);
                        expect([seen(), badge()], want || 'cleared').toEqual(['L', want]);
                        engine.svgReadMs = 0;
                        take('a');
                        await pass(3000);
                    }
                });
                it.each([[1500, 20], [20, 1500], [1500, 400], [250, 40]])('the first read takes %i ms, and that of the operator %i ms', async (first, second) => {
                    for (const [act, want] of [[correct, '12'], [clear, '']] as const) for (const at of [30, 120, 280]) {
                        await slow(first);
                        take('L');
                        await until(() => engine.live === 'DECKLINK L');
                        await pass(12 + at);
                        await slow(second);
                        void act();
                        await pass(12_000);
                        expect([seen(), badge()], `${want || 'cleared'} after ${at} ms`).toEqual(['L', want]);
                        engine.svgReadMs = 0;
                        take('a');
                        await pass(3000);
                    }
                });
                it.each([40, 100, 200])('twice, %i ms apart: the last one counts', async (gap) => {
                    const as = (complianceRating: string) => void aether.casparPlayoutService.applyComplianceForItem!({ ...ROWS().find(({ id }) => id === 'L')!, complianceRating } as any);
                    for (const [one, two, want] of [[() => as('12'), () => as('8'), '8'], [clear, () => as('12'), '12'], [() => as('12'), clear, '']] as const) {
                        await slow(1000);
                        take('L');
                        await until(() => engine.live === 'DECKLINK L');
                        await pass(40);
                        one();
                        await pass(gap);
                        two();
                        await pass(12_000);
                        expect([seen(), badge()], want || 'cleared').toEqual(['L', want]);
                        engine.svgReadMs = 0;
                        take('a');
                        await pass(3000);
                    }
                });
                it.each([-200, -60, -20, 0, 20, 40, 60, 100, 200])('the clip under it ends, and it is corrected or cleared %i ms after that', async (at) => {
                    for (const [act, want] of [[correct, '12'], [clear, '']] as const) {
                        take('a');
                        await pass(3000);
                        engine.hasFallback = true;
                        engine.liveStartMs = engine.endsAt - Date.now() + 5000;
                        take('L');
                        await pass(engine.endsAt - Date.now() - 250);
                        await slow(1000);
                        await pass(250 + at);
                        void act();
                        await pass(9000);
                        expect([seen(), badge()], want || 'cleared').toEqual(['L', want]);
                        engine.svgReadMs = 0;
                    }
                });
                it('nobody touches it: it has its rating', async () => {
                    await slow(1000);
                    take('L');
                    await pass(5200);
                    expect([seen(), badge()]).toEqual(['L', '18']);
                });
            });
        });
        it('its rating is cleared, and then corrected, before the source opens', async () => {
            engine.hasSplit = pages !== 'one page';
            engine.liveStartMs = 2000;
            take('L');
            await pass(500);
            void aether.casparPlayoutService.clearCompliance!();
            await pass(500);
            void correct();
            await pass(8000);
            expect([seen(), badge()]).toEqual(['L', '12']);
        });
        it.each([40, 1000])('its page is gone, and the source opens after %i ms', async (ms) => {
            engine.liveStartMs = ms;
            [engine.hasLostPage, engine.page] = [true, ''];
            take('L');
            await pass(ms + 300);
            expect([seen(), badge()]).toEqual(['L', '18']);
        });
    });
    it('no page is loaded yet: it is, with the rating, before the source is asked for', async () => {
        press('STOP');
        await pass(3000);
        engine.crash();
        aether.isCasparConnected.value = false;
        await pass(500);
        engine.isDown = false;
        void aether.casparPlayoutService.connect();
        await pass(200);
        void aether.casparPlayoutService.clearBranding!();
        await pass(200);
        engine.hasLostPage = true;
        aether.__forkTestHooks.engineInstanceChanged('test');
        take('L');
        await until(() => engine.live === 'DECKLINK L');
        expect(badge()).toBe('18');
        await pass(3000);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
    it('the source has gone when the line comes: the clip keeps its own', async () => {
        engine.liveStartMs = 1000;
        engine.refusesLiveLines = () => {
            engine.refusesLiveLines = () => false;
            engine.dropLive();
            return false;
        };
        take('L');
        await isRight(5000);
        expect([seen(), badge()]).toEqual(['a', '16']);
    });
    it('the line comes when the source has its picture already', async () => {
        engine.liveStartMs = 0;
        take('L');
        await isRight(4000, MOMENT);
        expect([seen(), badge()]).toEqual(['L', '18']);
    });
});

describe('the clip under a live row is seen again: its own rating, not the one of that row', () => {
    const cut = () => { aether.casparPlayoutService.cutToLive!().catch(() => {}); };
    const back = () => { aether.casparPlayoutService.returnFromLive!().catch(() => {}); };
    const seen = () => [engine.live.replace('DECKLINK ', '') || engine.onAir, engine.badge];
    /** L over a clip, and a take over it of a file that is not there. */
    const failed = async () => { engine.missingRow = 'd'; take('d'); await pass(2500); };
    beforeEach(async () => { await onAir('a'); await studio(); take('L'); await pass(1500); });

    it('a take that failed, the Live button, and Return', async () => {
        await failed();
        expect(seen()).toEqual(['L', '18']);
        cut();
        await pass(1000);
        back();
        await pass(1000);
        expect(seen()).toEqual(['a', '16']);
    });
    it('a take that failed, and the source of the button goes away by itself', async () => {
        await failed();
        cut();
        await pass(1000);
        engine.dropLive();
        await pass(200);
        expect(seen()).toEqual(['a', '16']);
    });
    it('a take that failed, and the button is refused', async () => {
        await failed();
        engine.refusedLive = 'STUDIO';
        cut();
        await pass(2000);
        expect(seen()).toEqual(['a', '16']);
    });
    it('the button over the live row, and its source does not open: at once', async () => {
        engine.liveStartMs = 1e9;
        cut();
        await until(() => engine.live !== 'DECKLINK L');
        await pass(60);
        expect(engine.badge).toBe('16');
        engine.liveStartMs = 40;
        back();
        await pass(2000);
        expect(seen()).toEqual(['L', '18']);
    });
    it.each(['the live row', 'the button over it'])('the source of %s goes away by itself', async (which) => {
        if (which !== 'the live row') { cut(); await pass(1000); }
        engine.dropLive();
        await pass(200);
        expect(seen()).toEqual(['a', '16']);
        take('b');
        await pass(2000);
        expect(now()).toMatchObject(right('b'));
    });
    it('also when the row of that clip was deleted meanwhile', async () => {
        await edit((rows) => rows.filter((item) => item.id !== 'a'));
        engine.dropLive();
        await pass(200);
        expect(seen()).toEqual(['a', '16']);
    });
    it('also when a take had failed over that clip before', async () => {
        take('a');
        await pass(1500);
        await failed();
        expect(now()).toMatchObject(right('a'));
        take('L');
        await pass(1500);
        await edit((rows) => rows.filter((item) => item.id !== 'a'));
        engine.dropLive();
        await pass(200);
        expect(seen()).toEqual(['a', '16']);
    });
    it('and the new one when its row was edited meanwhile', async () => {
        await edit((rows) => rows.map((item) => item.id === 'a' ? { ...item, complianceRating: '12' } : item));
        engine.dropLive();
        await pass(200);
        expect(seen()).toEqual(['a', '12']);
    });
    it('the engine does not say which clip that is: nothing waits for it, and the next take has its own', async () => {
        await failed();
        engine.losesProbe = true;
        cut();
        await pass(1000);
        expect(engine.live).toBe('STUDIO');
        back();
        await pass(300);
        expect(engine.live).toBe('');
        engine.losesProbe = false;
        take('b');
        await pass(2000);
        expect(now()).toMatchObject(right('b'));
    });
    it('with a page for the logo and one for the badge', async () => {
        void aether.casparPlayoutService.stop();
        await pass(3000);
        for (const id of ['a', 'L']) { take(id); await pass(1500); }
        await failed();
        cut();
        await pass(1000);
        expect([engine.live, engine.badge, engine.opacity]).toEqual(['STUDIO', '', 0]);
        back();
        await pass(1500);
        expect(now()).toEqual(right('a'));
    });
    describe('after a take that failed over it, the Live button and Return, the rundown goes on from that clip', () => {
        it.each(['L', 'b'])('it ends in the moment of Return, without a fallback, and %s is next: that comes', async (next) => {
            const stands: number[] = [];
            for (let before = 0; before <= 260; before += 3) {
                edited = null;
                engine = new ForkEngine();
                engine.random = seeded(before + 50);
                engine.holdsLastFrame = true;
                engine.clipMs = (row) => (row === 'a' ? 12_000 : 60_000);
                await onAir('a');
                await studio();
                await edit((rows) => rows.filter((item) => next === 'b' || !['b', 'c'].includes(item.id)));
                await pass(1000);
                const end = engine.endsAt;
                take('M');
                await pass(1500);
                await failed();
                cut();
                await pass(end - before - Date.now());
                back();
                await pass(4000);
                const is = engine.live.replace('DECKLINK ', '') || engine.onAir;
                // One that had ended before the way back: the operator goes on, as after any take that failed.
                if (is !== next && now().row !== 'd') stands.push(before);
                aether.isCasparConnected.value = false;
                vi.clearAllTimers();
            }
            expect(stands).toEqual([]);
        });
        it('STOP while the logo of that clip is still read: nothing is on air, and Return says no error', async () => {
            const { useSettingsStore } = await import('../../stores/settings');
            const settings = useSettingsStore();
            const wrong: string[] = [];
            for (let gap = 100; gap <= 1500; gap += 50) {
                engine.missingRow = '';
                engine.svgReadMs = 0;
                await onAir('a');
                take('L');
                await pass(1500);
                await failed();
                cut();
                await pass(1000);
                engine.svgReadMs = 1500;
                settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: `stop-${gap}.svg` } } as any);
                let error = '';
                aether.casparPlayoutService.returnFromLive!().catch((why) => { error = String(why); });
                await pass(gap);
                press('STOP');
                await pass(4000);
                const { clip, live, row } = now();
                if (error || clip || live || row) wrong.push(`${gap} ms: ${error} ${clip} ${live} ${row}`);
                engine = new ForkEngine();
            }
            expect(wrong).toEqual([]);
        });
        const wayBack = async () => { await failed(); cut(); await pass(1000); back(); await pass(1500); };
        /** The rows in the order in which they came on air from here on, and the most that was black. */
        const played = async (ms: number) => {
            const rows: string[] = [];
            let black = 0, most = 0;
            for (let at = 0; at < ms; at += 20) {
                const { clip, live } = now(), is = live.replace('DECKLINK ', '') || clip;
                black = is ? 0 : black + 20;
                most = Math.max(most, black);
                if (is && is !== rows.at(-1)) rows.push(is);
                await pass(20);
            }
            return { rows: rows.join(''), most };
        };
        it('its queue is behind it, once each', async () => {
            engine.log = [];
            await wayBack();
            expect(now()).toEqual(right('a'));
            const sent = engine.log.slice(engine.log.lastIndexOf('CLEAR 1-20'));
            expect(['b', 'c'].map((id) => sent.filter((line) => line.startsWith('QUEUE ') && line.endsWith(` ${id}`)).length)).toEqual([1, 1]);
        });
        it('the next ones come in their turn, without a gap', async () => {
            await wayBack();
            expect(await played(120_000)).toEqual({ rows: 'abc', most: 0 });
        });
        it('a live row right behind it comes too', async () => {
            await edit((rows) => rows.filter((item) => item.id !== 'b' && item.id !== 'c'));
            take('a');
            await pass(1500);
            const usual = await played(80_000);
            expect(usual.rows).toBe('aL');
            take('a');
            await pass(1500);
            take('M');
            await pass(1500);
            await wayBack();
            const { rows, most } = await played(80_000);
            expect(rows).toBe('aL');
            expect(most).toBeLessThanOrEqual(usual.most + 20);
        });
        it('but not when it has ended, or its row was deleted', async () => {
            await edit((rows) => rows.filter((item) => item.id !== 'a'));
            await wayBack();
            expect([now().clip, now().queue, now().row]).toEqual(['a', '', 'd']);
        });
        it.each([['b', 0], ['b', 15], ['b', 30], ['STOP', 0], ['STOP', 15], ['STOP', 30]] as const)('nor when %s comes %i ms after Return', async (key, gap) => {
            await failed();
            cut();
            await pass(1000);
            back();
            await pass(gap);
            press(key);
            await pass(3000);
            expect(now()).toMatchObject(key === 'STOP' ? { clip: '', live: '', row: null } : right(key));
        });
    });
    it('its badge is back before a live row that comes next holds the engine', async () => {
        for (const gap of [0, 3, 10, 20, 40, 80, 150, 250, 300]) for (let start = 0; start <= 160; start += 10) {
            Object.assign(engine, { liveMs: 0, hidesItself: false });
            take('a');
            await pass(1000);
            Object.assign(engine, { liveMs: 280, liveStartMs: start });
            cut();
            await pass(gap);
            engine.longestBare = 0;
            take('L');
            await pass(1500);
            expect(engine.longestBare, `${gap} ms, first frame after ${start} ms`).toBeLessThanOrEqual(60);
        }
    });
    it('and none when nothing is under it', async () => {
        engine.foreground = null;
        engine.dropLive();
        await pass(200);
        expect(seen()).toEqual(['', 'none']);
    });
});

// The order of buttons of the random run 340, at each moment: the take is tried again, or has just failed.
it('a take that fails over a live row, the Live button and Return: the rating is the one of what is seen, at 1892 moments', async () => {
    const wrong: string[] = [];
    for (let toButton = 0; toButton <= 1700; toButton += 20) for (const toReturn of [0, 5, 10, 15, 20, 25, 30, 40, 60, 100, 200]) for (const hasFallback of [true, false]) {
        const random = seeded(toButton * 977 + toReturn * 31 + 7);
        engine = new ForkEngine();
        engine.hasFallback = hasFallback;
        await connected();
        await studio();
        take('a');
        await pass(1000);
        take('L');
        await pass(1000);
        Object.assign(engine, { random, missingRow: 'd', startMs: 100 });
        take('d');
        await pass(toButton);
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(toReturn);
        if (aether.isLiveActive.value) aether.casparPlayoutService.returnFromLive!().catch(() => {});
        await pass(8000);
        const is = engine.live.replace('DECKLINK ', '') || engine.onAir;
        const rating = is === 'STUDIO' ? '' : ROWS().find((item) => item.id === is)?.complianceRating ?? '';
        if (engine.badge !== rating) wrong.push(`${toButton} ${toReturn} ${hasFallback}: ${JSON.stringify(now())}`);
        aether.isCasparConnected.value = false;
        vi.clearAllTimers();
    }
    expect(wrong).toEqual([]);
}, 120_000);

describe('Return with the rating of a live row to take off, and an order after it', () => {
    /** The rating that was drawn last is the one of a live row, and the source of the button is on air. */
    const before: Record<string, () => Promise<void>> = {
        'a take over a live row fails, then the Live button': async () => {
            engine.missingRow = 'd';
            for (const id of ['L', 'd']) { take(id); await pass(1500); }
            void aether.casparPlayoutService.cutToLive!();
        },
        'the same, and the engine did not say which clip plays': async () => {
            engine.missingRow = 'd';
            for (const id of ['L', 'd']) { take(id); await pass(1500); }
            engine.losesProbe = true;
            void aether.casparPlayoutService.cutToLive!();
            await pass(1000);
            engine.losesProbe = false;
        },
        'a take over a live row fails, and that row is still there': async () => {
            engine.missingRow = 'd';
            for (const id of ['L', 'd']) { take(id); await pass(1500); }
        },
    };
    const after: Record<string, { order: () => void; live: string }> = {
        'a live row': { order: () => take('M'), live: 'DECKLINK M' },
        'the Live button': { order: () => { aether.casparPlayoutService.cutToLive!().catch(() => {}); }, live: 'STUDIO' },
        'a clip that plays': { order: () => take('e'), live: '' },
        'a clip that fails': { order: () => take('g'), live: '' },
        'nothing': { order: () => {}, live: '' },
        // It takes off what was there before the engine refuses it.
        'a live row that is refused': { order: () => { engine.refusedLive = 'DECKLINK N'; take('N'); }, live: '' },
        'the Live button, refused': { order: () => { engine.refusedLive = 'STUDIO'; aether.casparPlayoutService.cutToLive!().catch(() => {}); }, live: '' },
    };
    let logos = 0;
    const slow: Record<string, () => Promise<void>> = {
        'as it is': async () => {},
        'a logo that takes 1 s': async () => {
            const { useSettingsStore } = await import('../../stores/settings');
            const settings = useSettingsStore();
            engine.svgReadMs = 1000;
            // Each file is read once.
            settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: `slow-${logos += 1}.svg` } } as any);
        },
        'an engine that takes 200 ms to say what plays': async () => { engine.probeAnswerMs = 200; },
    };
    for (const [start, begin] of Object.entries(before)) for (const [what, { order, live: wanted }] of Object.entries(after)) it.each(Object.keys(slow))(`${start}; Return, then ${what}: what was asked for last is on air (%s)`, async (how) => {
        const wrong: string[] = [];
        for (let gap = 0; gap <= 600; gap += 20) {
            engine = new ForkEngine();
            engine.random = seeded(gap + 3);
            await onAir('a');
            await studio();
            await begin();
            await pass(1500);
            expect(engine.live).toMatch(/^(STUDIO|DECKLINK L)/);
            await slow[how]!();
            engine.missingRow = 'g';
            aether.casparPlayoutService.returnFromLive!().catch(() => {});
            await pass(gap);
            order();
            await pass(8000);
            const is = engine.live.replace('DECKLINK ', '') || engine.onAir;
            const rating = is === 'STUDIO' ? '' : ROWS().find((item) => item.id === is)?.complianceRating ?? '';
            if (engine.live !== wanted || engine.badge !== rating || (what === 'a clip that plays' && is !== 'e')) wrong.push(`${gap} ms: ${JSON.stringify(now())}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        expect(wrong).toEqual([]);
    }, 60_000);

    for (const [start, begin] of Object.entries(before)) it.each(Object.keys(slow))(`${start}; Return, then the Live button: no badge over the new source, from its first frame on (%s)`, async (how) => {
        const wrong: string[] = [];
        for (const liveMs of [0, 200]) for (let gap = 0; gap <= 600; gap += 20) {
            engine = new ForkEngine();
            engine.random = seeded(gap + 3);
            await onAir('a');
            await studio();
            await begin();
            await pass(1500);
            await slow[how]!();
            engine.liveMs = liveMs;
            aether.casparPlayoutService.returnFromLive!().catch(() => {});
            await pass(gap);
            const plays = engine.log.length;
            aether.casparPlayoutService.cutToLive!().catch(() => {});
            let seen = 0;
            for (let at = 0; at < 3500; at += 10) {
                await pass(10);
                if (engine.log.slice(plays).some((line) => line.startsWith('PLAY 1-20')) && engine.live && engine.isLiveSeen && engine.badge) seen += 10;
            }
            if (seen || !engine.live) wrong.push(`${gap} ms, opens in ${liveMs}: ${seen} ms, on air ${engine.live}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        expect(wrong).toEqual([]);
    }, 60_000);
});

describe('the Live button of TAKE HELD, which is there also while the source is up', () => {
    const cut = () => { aether.casparPlayoutService.cutToLive!().catch(() => {}); };
    const press: Record<string, () => void> = { L: () => take('L'), M: () => take('M'), d: () => take('d'), LIVE: cut, BACK: () => { aether.casparPlayoutService.returnFromLive!().catch(() => {}); } };
    let logos = 0;
    for (const order of ['LIVE d LIVE M', 'L LIVE d LIVE M', 'L LIVE d LIVE L', 'L LIVE d BACK LIVE', 'L LIVE d LIVE BACK', 'L d LIVE LIVE'])
        it.each(['', 'STUDIO', 'DECKLINK M'])(`${order}: what is on air has its own rating (refused: %s)`, async (refused) => {
            const { useSettingsStore } = await import('../../stores/settings');
            const settings = useSettingsStore();
            const wrong: string[] = [];
            for (const slow of ['nothing', 'the logo', 'the engine']) for (let gap = 0; gap <= 600; gap += 40) {
                engine = new ForkEngine();
                engine.random = seeded(gap + 3);
                await onAir('a');
                await studio();
                engine.missingRow = 'd';
                const keys = order.split(' '), last = keys.pop()!, before = keys.pop()!;
                for (const key of keys) { press[key]!(); await pass(1500); }
                if (slow === 'the engine') engine.probeAnswerMs = 200;
                if (slow === 'the logo') {
                    engine.svgReadMs = 1500;
                    settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: `held-${logos += 1}.svg` } } as any);
                }
                engine.refusedLive = refused;
                press[before]!();
                await pass(gap);
                press[last]!();
                await pass(8000);
                const seen = engine.live.replace('DECKLINK ', '') || engine.onAir;
                const rating = ROWS().find((item) => item.id === seen)?.complianceRating ?? '';
                if (engine.badge !== rating) wrong.push(`${slow}, ${gap} ms: ${engine.badge} on ${seen}`);
                aether.isCasparConnected.value = false;
                vi.clearAllTimers();
            }
            expect(wrong).toEqual([]);
        }, 60_000);
});

describe('the sound of the clip under a live source', () => {
    const cut = () => { aether.casparPlayoutService.cutToLive!().catch(() => {}); };
    const back = () => { aether.casparPlayoutService.returnFromLive!().catch(() => {}); };
    const isRight = () => expect({ volume: engine.volume, silence: engine.longestSilence }, engine.log.join(', ')).toEqual(heard());
    beforeEach(async () => { await onAir('a'); await studio(); });

    it('goes with the first frame of the source, not with the button', async () => {
        engine.liveStartMs = 700;
        cut();
        await pass(600);
        expect([engine.live, engine.volume]).toEqual(['STUDIO', 1]);
        await pass(300);
        expect(engine.volume).toBe(0);
        back();
        await pass(200);
        expect([engine.live, engine.volume]).toEqual(['', 1]);
        isRight();
    });
    it('a source that never shows a frame leaves it on', async () => {
        engine.liveStartMs = 1e9;
        cut();
        await pass(5000);
        expect(engine.volume).toBe(1);
    });
    it.each([0, 5, 12, 20, 40, 90])('Live again %i ms after Return, and Return', async (gap) => {
        cut();
        await pass(1000);
        back();
        await pass(gap);
        cut();
        await pass(1500);
        expect(engine.live).toBe('STUDIO');
        isRight();
        back();
        await pass(1000);
        expect(engine.live).toBe('');
        isRight();
    });
    it.each([['L', 'd'], ['L', 'STOP'], ['L', 'M'], ['L', 'N']])('%s, then %s', async (first, second) => {
        engine.refusedLive = 'DECKLINK N';
        engine.hasFallback = true;
        take(first);
        await pass(2000);
        expect(engine.volume).toBe(0);
        press(second);
        await pass(4000);
        isRight();
        take('f');
        await pass(2000);
        expect([engine.onAir, engine.volume]).toEqual(['f', 1]);
        isRight();
    });
    it('the source goes away by itself: it is back at once', async () => {
        cut();
        await pass(1000);
        engine.dropLive();
        await pass(120);
        expect(engine.volume).toBe(1);
    });
    it('the source goes away and nobody says so: it is back after a look', async () => {
        engine.tellLeft = () => {};
        cut();
        await pass(1000);
        engine.dropLive();
        await pass(2500);
        expect(engine.volume).toBe(1);
    });
    it('the report about a source from before does not bring it back over a new one', async () => {
        const told: string[] = [];
        engine.tellLeft = (tag) => { told.push(tag); };
        cut();
        await pass(1000);
        back();
        await pass(100);
        cut();
        await pass(1000);
        expect(told).toHaveLength(1);
        aether.__forkTestHooks.liveLeft(told[0]!);
        await pass(1000);
        expect(engine.volume).toBe(0);
    });
    it('refused many times: it is asked for until the engine says yes, and a take brings it too', async () => {
        let isRefused = true;
        engine.refusesSound = () => isRefused;
        cut();
        await pass(1000);
        back();
        await pass(3000);
        expect(engine.volume).toBe(0);
        take('f');
        await pass(1000);
        expect([engine.onAir, engine.volume]).toEqual(['f', 1]);
        engine.volume = 0;
        isRefused = false;
        await pass(1000);
        expect(engine.volume).toBe(1);
    });
    it('the connection is lost under the source, and that is gone meanwhile', async () => {
        cut();
        await pass(1000);
        engine.isDown = true;
        aether.isCasparConnected.value = false;
        engine.live = '';
        (engine as any).source = null;
        await pass(3000);
        engine.isDown = false;
        void aether.casparPlayoutService.connect();
        await pass(4000);
        expect(engine.volume).toBe(1);
    });
    it('an Aether that opens again over a source does not know it, and brings the sound back after it', async () => {
        take('L');
        await pass(2000);
        aether.isCasparConnected.value = false;
        await connected();
        expect([engine.live, engine.volume]).toEqual(['DECKLINK L', 0]);
        take('f');
        await pass(2000);
        expect([engine.live, engine.volume]).toEqual(['', 1]);
    });
    it('the row after a live row comes by itself under the Live button: that stays, and the clip is not heard', async () => {
        await edit((rows) => rows.map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
        take('L');
        await pass(1000);
        cut();
        await pass(6000);
        expect(now()).toMatchObject({ clip: 'd', live: 'STUDIO', row: 'd', queue: 'e' });
        expect([aether.isLiveActive.value, engine.volume]).toEqual([true, 0]);
        back();
        await pass(500);
        expect(now()).toMatchObject(onlyClip('d'));
        expect(aether.isLiveActive.value).toBe(false);
        isRight();
    });
    it.each([0, 200].flatMap((slow) => [-500, -300, -200, -100, -60, -40, -20, -5, 0, 5, 20, 40, 60, 100, 200, 400].map((when) => [slow, when] as const)))('a refused source of the button (%i ms), %i ms from the end of the live row: that goes, and the clip after it is seen', async (slow, when) => {
        await edit((rows) => rows.map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
        [engine.refusedLive, engine.liveMs, engine.startMs] = ['STUDIO', slow, 120];
        take('L');
        const end = await new Promise<number>((done) => { const from = Date.now(); void pass(1).then(() => done(from + 5000)); });
        await pass(Math.max(0, end + when - Date.now()));
        cut();
        await pass(9000);
        expect(now(), engine.log.join(', ')).toMatchObject(onlyClip('d'));
        expect(aether.isLiveActive.value).toBe(false);
        isRight();
    });
    it.each([0, 100, 400].flatMap((slow) => [20, 60, 100, 200, 300, 400].map((when) => [slow, when] as const)))('the button (opens in %i ms) %i ms after a take over a live row: the clip is heard after it', async (slow, when) => {
        await studio();
        take('L');
        await pass(1000);
        [engine.liveMs, engine.startMs, engine.liveStartMs] = [slow, 200, 600];
        take('f');
        await pass(when);
        cut();
        await pass(6000);
        expect([engine.live, aether.isLiveActive.value, engine.volume], engine.log.join(', ')).toEqual(['STUDIO', true, 0]);
        engine.dropLive();
        await pass(500);
        expect([engine.live, engine.volume]).toEqual(['', 1]);
        isRight();
    });
    it('a wrong answer about the live layer that is no 404 does not count', async () => {
        const invoke = engine.invoke;
        take('L');
        await pass(1000);
        engine.invoke = async (cmd: string, args: any = {}) => {
            if (String(args.cmd).startsWith('INFO 1-20')) throw new Error('Error (code 403)');
            return invoke(cmd, args);
        };
        await pass(5000);
        expect([engine.live, engine.volume]).toEqual(['DECKLINK L', 0]);
    });
    it('the row after a live row takes off the source of that row', async () => {
        await edit((rows) => rows.map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
        take('L');
        await pass(7000);
        expect(now()).toMatchObject(onlyClip('d'));
        isRight();
    });
    it('Skip of a take that failed is an order: it takes the source of the button off', async () => {
        engine.missingRow = 'a';
        cut();
        await pass(1000);
        take('a');
        await pass(4000);
        expect(engine.live).toBe('STUDIO');
        const { skipFailedTake } = await import('../playRow');
        void skipFailedTake();
        await pass(3000);
        expect([engine.onAir, engine.live]).toEqual(['b', '']);
        isRight();
    });
    it('Skip, and the next row cannot play either: the one after it still takes the source of the button off', async () => {
        engine.missingRow = 'a';
        cut();
        await pass(1000);
        take('a');
        await pass(4000);
        engine.missingRow = 'b';
        const { skipFailedTake } = await import('../playRow');
        void skipFailedTake();
        await pass(6000);
        expect([engine.onAir, engine.live]).toEqual(['c', '']);
        isRight();
    });
    it('Skip, and the next row cannot play either: the one after it still takes the source of the button off', async () => {
        engine.missingRow = 'a';
        cut();
        await pass(1000);
        take('a');
        await pass(4000);
        engine.missingRow = 'b';
        const { skipFailedTake } = await import('../playRow');
        void skipFailedTake();
        await pass(6000);
        expect([engine.onAir, engine.live]).toEqual(['c', '']);
        isRight();
    });
    it.each([45, 50])('Skip %i ms after the button, over a live row, is the newer order: the source of the button does not stay', async (gap) => {
        const { advanceNext } = await import('../caspar');
        engine.startMs = 80;
        take('L');
        await pass(2000);
        engine.startMs = 400;
        cut();
        await pass(gap);
        void advanceNext(false, null, true);
        await pass(5000);
        expect([engine.live, engine.onAir, engine.volume, aether.isLiveActive.value]).toEqual(['', 'd', 1, false]);
    });
    it('without a live source nothing about sound is sent with a take', async () => {
        const { invoke } = await import('@tauri-apps/api/core');
        vi.mocked(invoke).mockClear();
        take('f');
        await pass(2000);
        press('STOP');
        await pass(2000);
        expect(JSON.stringify(vi.mocked(invoke).mock.calls)).not.toContain('VOLUME');
    });
});

/** `TAKES=1500 npx vitest run lastTakeWins` for the long run. */
const RUNS = Number(process.env.TAKES ?? 60);
const pick = <T,>(random: () => number, from: readonly T[]) => from[Math.floor(random() * from.length)]!;
describe('at random', () => {
    const KEYS = ['a', 'b', 'd', 'f', 'L', 'M', 'N', 'STOP'] as const;
    for (const part of [0, 1, 2]) it(`${RUNS / 3} runs, part ${part + 1}`, async () => {
        const wrong: string[] = [];
        for (let seed = part; seed < RUNS; seed += 3) {
            const random = seeded(seed * 7919 + 1);
            engine = new ForkEngine();
            engine.hasFallback = random() < 0.5;
            if (seed % 2) {
                engine.put('a', ['b', 'c']);
                await open();
                engine.random = random;
                void aether.casparPlayoutService.connect();
                await pass(random() * 300);
            } else {
                engine.clipMs = (id) => (id === 'a' ? 4_000 + random() * 200 : 60_000);
                await connected();
                take('a');
                await pass(random() < 0.5 ? 2000 : 3900 + random() * 400);
                engine.random = random;
            }
            engine.clipMs = () => 60_000;
            engine.startMs = 40 + random() * 120;
            const isLate = random() < 0.3;
            if (isLate) engine.eventMs = () => 100 + random() * 500;
            // Late reports of a clock that is ahead cannot be told from new ones.
            if (random() < 0.3) engine.clockMs = (isLate ? -1 : random() - 0.5) * 10_000 * random();
            const keys = Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(random, KEYS));
            keys.push(pick(random, KEYS.slice(0, -1)));
            for (const key of keys) {
                press(key);
                await pass(random() < 0.3 ? 0 : random() * 250);
            }
            await pass(6000);
            const want = { ...right(keys.at(-1)!), ...heard() };
            const is = { ...now(), volume: engine.volume, silence: engine.longestSilence } as Record<string, unknown>;
            const bad = Object.entries(want).filter(([name, value]) => is[name] !== value).map(([name, value]) => `${name} ${is[name]} not ${value}`);
            if (bad.length) wrong.push(`#${seed} ${keys.join(' ')}: ${bad.join('; ')} | ${engine.log.join(', ')}`);
            // Nothing of this run may reach the next one.
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        if (process.env.TAKES) process.stdout.write(`\n${wrong.length} wrong of ${RUNS / 3}\n${wrong.slice(0, 5).join('\n')}\n`);
        expect(wrong.slice(0, 5)).toEqual([]);
    }, 300_000);
    // d is not there, N is refused, and somebody uses the Live button.
    const FAULTY = ['a', 'b', 'd', 'f', 'L', 'M', 'N', 'LIVE', 'BACK', 'STOP'] as const;
    for (const part of [0, 1, 2]) it(`${RUNS / 3} runs with faults, part ${part + 1}`, async () => {
        const wrong: string[] = [];
        for (let seed = part; seed < RUNS; seed += 3) {
            const random = seeded(seed * 6007 + 11);
            engine = new ForkEngine();
            engine.hasFallback = random() < 0.5;
            await connected();
            await studio();
            take('a');
            await pass(2000);
            engine.random = random;
            const isSoundRefused = random() < 0.3;
            Object.assign(engine, { missingRow: 'd', refusedLive: 'DECKLINK N', startMs: 40 + random() * 400, liveMs: random() < 0.5 ? 0 : random() * 400, refusesSound: () => isSoundRefused && random() < 0.5 });
            const keys = Array.from({ length: 2 + Math.floor(random() * 4) }, () => pick(random, FAULTY));
            for (const key of keys) {
                if (key === 'LIVE') aether.casparPlayoutService.cutToLive!().catch(() => {});
                // The way back is there only while the source of the button is up.
                else if (key === 'BACK') { if (aether.isLiveActive.value) aether.casparPlayoutService.returnFromLive!().catch(() => {}); }
                else press(key);
                await pass(random() < 0.3 ? 0 : random() < 0.7 ? random() * 250 : random() * 3000);
            }
            await pass(8000);
            const is = now();
            const seen = is.live.replace('DECKLINK ', '') || is.clip;
            const rating = ROWS().find((item) => item.id === seen)?.complianceRating;
            const bad: unknown[] = [
                // After a STOP nothing comes by itself.
                !seen && !keys.includes('STOP') && 'black',
                seen && keys.at(-1) === 'STOP' && `${seen} after STOP`,
                rating && is.badge !== rating && `rating ${is.badge} on ${seen}`,
                is.live === 'STUDIO' && is.badge && `rating ${is.badge} on the button`,
                !is.live && !engine.opacity && 'a badge that nobody sees',
                !isSoundRefused && engine.longestBare > SILENCE_MS && `no badge for ${engine.longestBare} ms`,
                !is.live && rating && is.queue !== BEHIND[seen] && `queue ${is.queue} behind ${seen}`,
                engine.volume !== heard().volume && `volume ${engine.volume} on ${seen}`,
                !isSoundRefused && engine.longestSilence > SILENCE_MS && `silent for ${engine.longestSilence} ms`,
                (is.live === 'STUDIO') !== aether.isLiveActive.value && `button ${aether.isLiveActive.value} on ${seen}`,
            ];
            // Whatever happened, the next good take is up alone.
            take('f');
            await pass(3000);
            bad.push(...Object.entries(right('f')).filter(([name, value]) => (now() as any)[name] !== value).map(([name]) => `then f: ${name} ${(now() as any)[name]}`));
            if (aether.isLiveActive.value) bad.push('then f: button');
            if (!engine.volume) bad.push('then f: silent');
            bad.splice(0, bad.length, ...bad.filter(Boolean));
            if (bad.length) wrong.push(`#${seed} ${keys.join(' ')}: ${bad.join('; ')} | ${engine.log.join(', ')}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        if (process.env.TAKES) process.stdout.write(`\n${wrong.length} faulty wrong of ${RUNS / 3}\n${wrong.slice(0, 6).join('\n')}\n`);
        expect(wrong.slice(0, 5)).toEqual([]);
    }, 300_000);
    // Short clips, rows that are deleted, files that are not ready or not there. No clip is cut that the operator did not cut.
    for (const part of [0, 1, 2]) it(`${RUNS / 3} runs with clips that end, part ${part + 1}`, async () => {
        const wrong: string[] = [];
        for (let seed = part; seed < RUNS; seed += 3) {
            const random = seeded(seed * 6007 + 29);
            engine = new ForkEngine();
            edited = ROWS().map((item) => (item.id === 'd' && random() < 0.6 ? { ...item, ingestorStatus: 'processing' } : item));
            const lengths = Object.fromEntries('abcdefg'.split('').map((id) => [id, 3000 + random() * 9000]));
            Object.assign(engine, { hasFallback: random() < 0.5, holdsLastFrame: random() < 0.7, clipMs: (id: string) => lengths[id] ?? 60_000 });
            await connected();
            await studio();
            take('a');
            await pass(1000);
            engine.random = random;
            // With `LOST=1` answers of the engine get lost too. After a take that failed a clip can then be cut (known).
            const lost = process.env.LOST && random() < 0.4 ? random() : 0;
            Object.assign(engine, { missingRow: 'd', refusedLive: 'DECKLINK N', startMs: 40 + random() * 200, losesInfo: () => random() < lost });
            const { useRundownStore } = await import('../../stores/rundown');
            const keys = Array.from({ length: 2 + Math.floor(random() * 3) }, () => pick(random, ['a', 'b', 'd', 'd', 'e', 'L', 'N', 'N', 'LIVE', 'BACK', 'EDIT', 'EDIT'] as const));
            const bad: unknown[] = [];
            const taken = new Map<string, number>([['a', Date.now()]]);
            let on = { tag: '', endsAt: 0 };
            const watch = async (ms: number) => {
                for (let at = 0; at < ms; at += 10) {
                    await pass(10);
                    const clip = (engine as any).foreground;
                    if (!clip?.shown || clip.tag === on.tag) continue;
                    const id = engine.onAir;
                    if (on.tag && on.tag !== 'fallback' && on.endsAt > Date.now() + 20 && Date.now() - (taken.get(id) ?? 0) > 4500) bad.push(`${clip.tag} cuts ${on.tag}`);
                    on = { tag: clip.tag, endsAt: engine.endsAt };
                }
                if (!(engine as any).foreground) on = { tag: '', endsAt: 0 };
            };
            for (const key of keys) {
                if (key === 'LIVE') aether.casparPlayoutService.cutToLive!().catch(() => {});
                else if (key === 'BACK') { if (aether.isLiveActive.value) aether.casparPlayoutService.returnFromLive!().catch(() => {}); }
                else if (key === 'EDIT') {
                    const row = pick(random, ['a', 'b', 'c'] as const);
                    edited = edited!.filter((item) => item.id !== row);
                    useRundownStore().playlists[0]!.items = edited;
                    void aether.casparPlayoutService.refreshQueue!(edited);
                } else if (edited!.some((item) => item.id === key)) {
                    // A row whose file was not there is skipped when it is taken again.
                    if (taken.has(key) && 'dN'.includes(key)) for (const next of key === 'd' ? 'e' : 'fg') taken.set(next, Date.now());
                    taken.set(key, Date.now());
                    press(key);
                }
                await watch(random() < 0.3 ? 0 : random() < 0.6 ? random() * 400 : random() * 6000);
            }
            await watch(30_000);
            if ((engine.live === 'STUDIO') !== aether.isLiveActive.value) bad.push(`button ${aether.isLiveActive.value}, live ${engine.live}`);
            if (bad.length) wrong.push(`#${seed}${lost ? ' lost' : ''} ${keys.join(' ')}: ${bad.join('; ')} | ${engine.log.join(', ')}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        if (process.env.TAKES) process.stdout.write(`\n${wrong.length} ending wrong of ${RUNS / 3}\n${wrong.slice(0, 60).join('\n')}\n`);
        expect(wrong.slice(0, 5)).toEqual([]);
    }, 300_000);
    // Live rows that end by themselves, while the button is used and its source is often refused.
    for (const part of [0, 1, 2]) it(`${RUNS / 3} runs with live rows that end, part ${part + 1}`, async () => {
        const wrong: string[] = [];
        for (let seed = part; seed < RUNS; seed += 3) {
            const random = seeded(seed * 4001 + 7);
            engine = new ForkEngine();
            const seconds = 1 + Math.floor(random() * 5);
            edited = null;
            engine.hasFallback = random() < 0.5;
            await connected();
            await studio();
            take('a');
            await pass(1000);
            await edit((rows) => rows.map((item) => ('LM'.includes(item.id) ? { ...item, plannedDuration: seconds } : item)));
            await pass(200);
            engine.random = random;
            Object.assign(engine, { startMs: 40 + random() * 300, liveMs: random() * 300, liveStartMs: 40 + random() * 600 });
            take('L');
            await pass(seconds * 1000 * (0.7 + random() * 0.5));
            const keys = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(random, ['LIVE', 'LIVE', 'LIVE', 'BACK', 'L', 'b'] as const));
            for (const key of keys) {
                engine.refusedLive = random() < 0.6 ? 'STUDIO' : '';
                if (key === 'LIVE') aether.casparPlayoutService.cutToLive!().catch(() => {});
                else if (key === 'BACK') { if (aether.isLiveActive.value) aether.casparPlayoutService.returnFromLive!().catch(() => {}); }
                else press(key);
                await pass(random() < 0.6 ? random() * 300 : random() * 3000);
            }
            await pass(20_000);
            const is = now();
            const seen = is.live.replace('DECKLINK ', '') || is.clip;
            const rating = ROWS().find((item) => item.id === seen)?.complianceRating;
            const bad = [
                !seen && 'black',
                // Its time is long over.
                is.live.startsWith('DECKLINK') && `${is.live} over ${is.clip}`,
                rating && is.badge !== rating && `rating ${is.badge} on ${seen}`,
                engine.volume !== heard().volume && `volume ${engine.volume} on ${seen}`,
                engine.longestSilence > SILENCE_MS && `silent for ${engine.longestSilence} ms`,
                (is.live === 'STUDIO') !== aether.isLiveActive.value && `button ${aether.isLiveActive.value} on ${seen}`,
            ].filter(Boolean);
            if (bad.length) wrong.push(`#${seed} ${seconds.toFixed(1)} s ${keys.join(' ')}: ${bad.join('; ')} | ${engine.log.join(', ')}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        if (process.env.TAKES) process.stdout.write(`\n${wrong.length} live rows wrong of ${RUNS / 3}\n${wrong.slice(0, 6).join('\n')}\n`);
        expect(wrong.slice(0, 5)).toEqual([]);
    }, 300_000);
    // The row on air is deleted or moved, and the engine sometimes does not say what plays.
    for (const part of [0, 1, 2]) it(`${RUNS / 3} runs with a rundown that changes, part ${part + 1}`, async () => {
        const wrong: string[] = [];
        for (let seed = part; seed < RUNS; seed += 3) {
            const random = seeded(seed * 5003 + 17);
            engine = new ForkEngine();
            edited = null;
            engine.hasFallback = random() < 0.5;
            await connected();
            await studio();
            take('a');
            await pass(2000);
            engine.random = random;
            const lost = random() < 0.5 ? random() : 0;
            Object.assign(engine, { missingRow: 'd', refusedLive: 'DECKLINK N', startMs: 40 + random() * 400, liveMs: random() < 0.5 ? 0 : random() * 400, losesInfo: () => random() < lost });
            const { useRundownStore } = await import('../../stores/rundown');
            const keys = Array.from({ length: 2 + Math.floor(random() * 4) }, () => pick(random, [...FAULTY, 'EDIT', 'EDIT'] as const));
            const pressed = new Set<string>(['a', 'STUDIO', 'fallback', '']);
            const bad: unknown[] = [];
            let before = 'a';
            const watch = async (ms: number) => {
                for (let at = 0; at < ms; at += 10) {
                    await pass(Math.min(10, ms - at));
                    const seen = engine.live.replace('DECKLINK ', '') || engine.onAir;
                    // Nothing ends here: over a clip that plays comes only what the operator took.
                    if (seen !== before && !pressed.has(seen) && before !== 'fallback' && /^[a-z]/.test(before)) bad.push(`${seen} over ${before}`);
                    before = seen;
                }
            };
            for (const key of keys) {
                if (key === 'LIVE') aether.casparPlayoutService.cutToLive!().catch(() => {});
                else if (key === 'BACK') { if (aether.isLiveActive.value) aether.casparPlayoutService.returnFromLive!().catch(() => {}); }
                else if (key === 'EDIT') {
                    const row = aether.__forkTestHooks.state().currentKey;
                    const rows = (edited ?? ROWS()).filter((item) => item.id !== row || 'dfgLMN'.includes(row));
                    const moved = ROWS().find((item) => item.id === row);
                    // Before the live row L, or away.
                    if (random() < 0.5 && moved && !rows.some((item) => item.id === row)) rows.splice(rows.findIndex((item) => item.id === 'L'), 0, moved);
                    edited = rows;
                    useRundownStore().playlists[0]!.items = rows;
                    void aether.casparPlayoutService.refreshQueue!(rows);
                } else if (key === 'STOP' || (edited ?? ROWS()).some((item) => item.id === key)) {
                    // A row whose file was not there is skipped when it is taken again.
                    if (pressed.has(key) && 'dN'.includes(key)) pressed.add(key === 'd' ? 'e' : 'f');
                    pressed.add(key);
                    press(key);
                }
                await watch(random() < 0.3 ? 0 : random() < 0.7 ? random() * 250 : random() * 3000);
            }
            await watch(8000);
            if ((engine.live === 'STUDIO') !== aether.isLiveActive.value) bad.push(`button ${aether.isLiveActive.value} on ${before}`);
            engine.losesInfo = () => false;
            take('f');
            await pass(3000);
            bad.push(...Object.entries(right('f')).filter(([name, value]) => (now() as any)[name] !== value).map(([name]) => `then f: ${name} ${(now() as any)[name]}`));
            if (aether.isLiveActive.value) bad.push('then f: button');
            if (bad.length) wrong.push(`#${seed} ${keys.join(' ')}: ${bad.join('; ')} | ${engine.log.join(', ')}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        if (process.env.TAKES) process.stdout.write(`\n${wrong.length} changed wrong of ${RUNS / 3}\n${wrong.slice(0, 6).join('\n')}\n`);
        expect(wrong.slice(0, 5)).toEqual([]);
    }, 300_000);
});

/** A line of the log that puts something on air. */
const isShown = (line: string) => /^(PLAY 1-20|LOADBG|--) /.test(line);

describe('with a fallback, the end of the rundown is never black', () => {
    const black: string[] = [];
    const watch = async (ms: number) => { for (let at = 0; at < ms; at += 10) { await pass(10); if (!engine.onAir && !engine.live) black.push(`${at}`); } };
    const last = (id: string, status = 'ready') => edit((rows) => [...rows.filter((item) => 'ab'.includes(item.id)), ...rows.filter((item) => item.id === id && id !== 'b').map((item) => ({ ...item, ingestorStatus: status }))]);
    const setUp = async (id: string, status?: string) => {
        black.length = 0;
        Object.assign(engine, { hasFallback: true, missingRow: 'g', refusedLive: 'DECKLINK N' });
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : row === 'e' ? 3000 : 6000);
        await onAir('a');
        await last(id, status);
        await pass(300);
    };
    const over = (what: string) => {
        expect([black.length, engine.onAir, engine.live, engine.badge], `${what}: ${engine.log.join(', ')}`).toEqual([0, 'fallback', '', 'none']);
    };
    for (const [id, status, what] of [['g', 'ready', 'a file that is not there'], ['g', 'processing', 'a file that is not ready'], ['g', 'error', 'a marked file'], ['N', 'ready', 'a refused live row']] as const) {
        it(`${what} comes by itself as the last row`, async () => {
            await setUp(id, status);
            await watch(30_000);
            over('by itself');
        });
        for (const isDeleted of [false, true]) for (const before of [3000, 300, 20]) it(`${what}, the last row, is taken ${before} ms before the end of b${isDeleted ? ', and b is deleted' : ''}`, async () => {
            await setUp(id, status);
            take('b');
            await pass(2000);
            await pass(engine.endsAt - Date.now() - before);
            take(id);
            await watch(10);
            if (isDeleted) await edit(() => edited!.filter((item) => item.id !== 'b'));
            await watch(30_000);
            over('taken');
        });
        it(`${what}, the last row, is taken over the fallback`, async () => {
            await setUp('b');
            await watch(15_000);
            await last(id, status);
            take(id);
            await watch(10_000);
            over('over the fallback');
        });
    }
    for (const row of ['a', 'b']) for (const at of [-300, -100, -20, 0, 20, 100, 300]) it(`${row} is deleted ${at} ms from its end`, async () => {
        await setUp('b');
        if (row === 'b') { take('b'); await pass(2000); }
        await watch(engine.endsAt - Date.now() + at);
        await edit(() => edited!.filter((item) => item.id !== row));
        await watch(30_000);
        over('deleted');
    });
    // What the rig did: its fallback was put in the engine behind the back of Aether, whose own one was refused.
    for (const knows of [true, false]) it(`a marked last row, and Aether ${knows ? 'knows' : 'does not know'} of the fallback`, async () => {
        const answer = engine.invoke;
        if (!knows) engine.invoke = async (cmd: string, args?: any) => { if (cmd === 'caspar_fork_fallback' && args?.clip) throw new Error('404 FALLBACK FAILED'); return answer(cmd, args); };
        engine.missingRow = 'g';
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 6000);
        await onAir('a');
        engine.hasFallback = true;
        await last('g', 'error');
        await watch(30_000);
        expect([engine.onAir, engine.log.includes('CLEAR 1-10')], engine.log.join(', ')).toEqual(knows ? ['fallback', false] : ['', true]);
    });
    for (const at of [-300, -20, 20]) it(`every row is deleted ${at} ms from the end of b`, async () => {
        await setUp('b');
        take('b');
        await pass(2000);
        await watch(engine.endsAt - Date.now() + at);
        await edit(() => []);
        await watch(30_000);
        over('all deleted');
    });
    // A source that is still up at the end stays, until a STOP or a take.
    for (const button of [false, true]) it(`a live row with its time is the last one${button ? ', under the Live button' : ''}`, async () => {
        await setUp('b');
        await edit((rows) => [rows[0], { ...rows.find((item) => item.id === 'L'), plannedDuration: 20 }]);
        await watch(10_000);
        expect(engine.live, engine.log.join(', ')).toBe('DECKLINK L');
        if (button) { await studio(); void aether.casparPlayoutService.cutToLive!(); }
        await watch(30_000);
        if (button) { expect(engine.live).toBe('STUDIO'); void aether.casparPlayoutService.returnFromLive!(); await watch(3000); }
        expect([black.length, engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual([0, 'fallback', button ? '' : 'DECKLINK L', button ? 'none' : '18']);
        press('STOP');
        await pass(1000);
        expect([engine.onAir, engine.live]).toEqual(['', '']);
    });
    for (const id of ['g', 'N']) it(`${id} fails as the last row while L is on air, and the operator skips it`, async () => {
        await setUp('b');
        await edit((rows) => [rows[0], ...rows.filter((item) => item.id === 'L' || item.id === id)]);
        take('L');
        await watch(2000);
        take(id);
        await watch(3000);
        expect([engine.live, engine.badge], engine.log.join(', ')).toEqual(['DECKLINK L', '18']);
        void aether.advanceNext(false);
        await watch(10_000);
        expect([black.length, engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual([0, 'fallback', 'DECKLINK L', '18']);
        press('STOP');
        await pass(1000);
        expect([engine.onAir, engine.live]).toEqual(['', '']);
    });
    // Aether shows b to its end, and then what comes after it.
    for (const id of ['g', 'N']) for (const left of [20_000, 5000, 100, 80, 60, 50, 40, 30, 20, 15, 10, 5]) it(`${id} fails as the last row while b plays, and the operator skips it ${left} ms before the end of b`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 26_000);
        await edit((rows) => [rows[0], ...rows.filter((item) => item.id === 'b' || item.id === id)]);
        take('b');
        await watch(1000);
        take(id);
        await watch(4000);
        await watch(engine.endsAt - Date.now() - left);
        void aether.advanceNext(false);
        await watch(Math.min(left, 1000));
        const shown = () => [engine.onAir.split(':')[0], engine.badge, aether.__forkTestHooks.state().currentKey, aether.isCasparPlaying.value];
        if (left > 1000) {
            expect(shown(), engine.log.join(', ')).toEqual(['b', '12', 'b', true]);
            await watch(left - 1500);
            expect(shown(), engine.log.join(', ')).toEqual(['b', '12', 'b', true]);
        }
        await watch(5000);
        over('b');
        expect(shown(), engine.log.join(', ')).toEqual(['fallback', 'none', null, false]);
    });
    it('the operator skips the last row that failed while b plays, and puts another there: it comes after b', async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 26_000);
        await edit((rows) => [rows[0], ...rows.filter((item) => item.id === 'b' || item.id === 'g')]);
        take('b');
        await watch(1000);
        take('g');
        await watch(4000);
        void aether.advanceNext(false);
        await watch(1000);
        await edit((rows) => rows.filter((item) => 'abe'.includes(item.id)));
        await watch(engine.endsAt - Date.now() + 2000);
        expect([engine.onAir, aether.__forkTestHooks.state().currentKey, black.length], engine.log.join(', ')).toEqual(['e', 'e', 0]);
    });
    // The fallback does not come by itself over an empty layer. The badge of a row that is gone must not stay.
    for (const how of ['after a live row', 'taken after a live row', 'and the operator skips it']) it(`nothing is under a refused live row after a STOP, ${how}: no badge stays`, async () => {
        await setUp('b');
        await edit((rows) => rows.filter((item) => 'aLN'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 20 } : item)));
        press('STOP');
        await pass(1000);
        if (how !== 'and the operator skips it') { take('L'); await pass(2000); expect([engine.live, engine.badge]).toEqual(['DECKLINK L', '18']); }
        if (how !== 'after a live row') { take('N'); await pass(2000); }
        if (how === 'and the operator skips it') void aether.advanceNext(false);
        await pass(25_000);
        expect([engine.onAir, engine.live, engine.badge, aether.isCasparPlaying.value], engine.log.join(', ')).toEqual(['', '', 'none', false]);
    });
    for (const isEmpty of [false, true]) it(`the rundown ends under the Live button${isEmpty ? ' after a STOP' : ''}: the button stays, and no badge after the way back`, async () => {
        await setUp('b');
        await edit((rows) => rows.filter((item) => 'aLg'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 20 } : item)));
        await studio();
        if (isEmpty) { press('STOP'); await pass(1000); }
        take('L');
        await pass(8000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(25_000);
        expect([engine.live, aether.isLiveActive.value], engine.log.join(', ')).toEqual(['STUDIO', true]);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(3000);
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual([isEmpty ? '' : 'fallback', '', 'none']);
    });
    it('the Skip of a take that failed is gone with the next take, also while its source still opens', async () => {
        await setUp('g');
        take('g');
        await pass(4000);
        expect(aether.manualTakeFailure.value?.itemId).toBe('g');
        await edit((rows) => rows.filter((item) => 'bL'.includes(item.id)));
        engine.liveMs = 3000;
        take('L');
        await pass(1000);
        expect([engine.live, aether.manualTakeFailure.value], engine.log.join(', ')).toEqual(['', null]);
        await pass(4000);
        expect([engine.live, engine.badge]).toEqual(['DECKLINK L', '18']);
    });
    // A fallback that needs a moment to open: an empty layer after a clip is not an empty output.
    for (const openMs of [0, 20, 40, 80, 120, 200]) for (const [how, act] of [
        ['b ends, the last row', null], ['b ends, the only row', null], ['b ends, and a marked row follows', null],
        ['g fails 100 ms before the end of b', 'g'], ['N fails 100 ms before the end of b', 'N'],
        ['the operator skips g 5 ms before the end of b', 'skip'], ['b is deleted 100 ms before its end', 'delete'],
    ] as const) it(`${how}, and the fallback opens in ${openMs} ms: it is never cleared`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 8000);
        engine.fallbackMs = openMs;
        const others = { 'b ends, the only row': 'b', 'b ends, the last row': 'ab', 'N fails 100 ms before the end of b': 'abN' }[how as string] ?? 'abg';
        await edit((rows) => rows.filter((item) => others.includes(item.id)).map((item) => (item.id === 'g' && !act ? { ...item, ingestorStatus: 'error' } : item)));
        take('b');
        await pass(1000);
        if (act === 'skip') { take('g'); await pass(4000); }
        engine.log = [];
        await pass(engine.endsAt - Date.now() - (act === 'skip' ? 5 : 100));
        if (act === 'skip') void aether.advanceNext(false);
        else if (act === 'delete') await edit((rows) => rows.filter((item) => item.id === 'a'));
        else if (act) take(act);
        await pass(12_000);
        expect(engine.log.filter((line) => line === 'CLEAR 1-10' || line === '(clear 10)'), engine.log.join(', ')).toEqual([]);
        expect([engine.onAir, engine.live, engine.badge, aether.isCasparPlaying.value], engine.log.join(', ')).toEqual(['fallback', '', 'none', false]);
    });
    // The end asks the engine first. What the operator orders meanwhile wins.
    for (const from of ['a', 'STOP']) for (const gap of [0, 5, 10, 20, 40, 80]) for (const id of ['a', 'L', 'STOP']) it(`${id} ${gap} ms after the skip at the end, ${from === 'a' ? 'over a clip' : 'after a STOP'}`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 40_000);
        await edit((rows) => rows.filter((item) => 'aLg'.includes(item.id)).sort((x, y) => 'Lag'.indexOf(x.id) - 'Lag'.indexOf(y.id)));
        if (from === 'STOP') press('STOP');
        await pass(1000);
        take('g');
        await pass(4000);
        void aether.advanceNext(false);
        await pass(gap);
        press(id);
        await pass(4000);
        const want = { a: ['a', '', '16', true], L: [from === 'a' ? 'fallback' : '', 'DECKLINK L', '18', true], STOP: ['', '', 'none', false] }[id];
        expect([engine.onAir.split(':')[0], engine.live, engine.badge, aether.isCasparPlaying.value], engine.log.join(', ')).toEqual(want);
    });
    for (const left of [60, 30, 15, 5]) for (const gap of [0, 5, 10, 20, 40, 80, 150]) for (const id of ['a', 'L', 'STOP']) it(`${id} ${gap} ms after the skip ${left} ms before the end of b`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : row === 'b' ? 8000 : 40_000);
        await edit((rows) => rows.filter((item) => 'Labg'.includes(item.id)).sort((x, y) => 'Labg'.indexOf(x.id) - 'Labg'.indexOf(y.id)));
        take('b');
        await pass(1000);
        take('g');
        await pass(4000);
        await pass(engine.endsAt - Date.now() - left);
        void aether.advanceNext(false);
        await pass(gap);
        press(id);
        await pass(4000);
        const want = { a: ['a', '', '16', true], L: ['fallback', 'DECKLINK L', '18', true], STOP: ['', '', 'none', false] }[id];
        expect([engine.onAir, engine.live, engine.badge, aether.isCasparPlaying.value], engine.log.join(', ')).toEqual(want);
    });
    for (const prepareMs of [8, 100, 400]) for (const left of [-40, 0, 5, 10, 20, 40, 80, 120, 200, 400, 600]) for (const id of ['g', 'N']) it(`${id} is skipped ${left} ms before the end of b, a path needs ${prepareMs} ms: no badge of b on the fallback`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 8000);
        await edit((rows) => rows.filter((item) => 'ab'.includes(item.id) || item.id === id));
        take('b');
        await pass(1000);
        take(id);
        await pass(4500);
        engine.prepareMs = prepareMs;
        await pass(engine.endsAt - Date.now() - left);
        void aether.advanceNext(false);
        await pass(10_000);
        expect([engine.onAir, engine.live, engine.badge, aether.__forkTestHooks.state().currentKey], engine.log.join(', ')).toEqual(['fallback', '', 'none', null]);
    });
    for (const left of [4000, 300, 60, 20]) it(`a marked last row is taken ${left} ms before the end of b: b stays the row on air, and c follows`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 8000);
        await edit((rows) => rows.filter((item) => 'abcg'.includes(item.id)).map((item) => (item.id === 'g' ? { ...item, ingestorStatus: 'error' } : item)));
        take('b');
        await pass(1000);
        await pass(engine.endsAt - Date.now() - left);
        take('g');
        const shown = () => [engine.onAir.split(':')[0], engine.badge, aether.__forkTestHooks.state().currentKey, aether.isCasparPlaying.value];
        if (left > 1000) { await pass(1000); expect(shown(), engine.log.join(', ')).toEqual(['b', '12', 'b', true]); }
        await pass(left + 2000 - (left > 1000 ? 1000 : 0));
        expect(shown(), engine.log.join(', ')).toEqual(['c', '8', 'c', true]);
        await pass(10_000);
        expect(shown(), engine.log.join(', ')).toEqual(['fallback', 'none', null, false]);
    });
    for (const openMs of [0, 60, 120, 200]) for (const after of [0, 20, 50, 90, 130, 180]) for (const isReported of [true, false]) it(`a marked last row is taken ${after} ms after the end of b${isReported ? ' was reported' : ''}, the fallback opens in ${openMs} ms: it stays`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 6000);
        engine.fallbackMs = openMs;
        await edit((rows) => rows.filter((item) => 'abg'.includes(item.id)).map((item) => (item.id === 'g' ? { ...item, ingestorStatus: 'error' } : item)));
        take('b');
        await pass(1000);
        await pass(engine.endsAt - Date.now());
        if (isReported) await until(() => !aether.isCasparPlaying.value);
        await pass(after);
        take('g');
        await pass(5000);
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual(['fallback', '', 'none']);
    });
    for (const seconds of [20, 3]) it(`L stays up at the end, over a clip that ends under it, L has ${seconds} s: it keeps its badge`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 12_000);
        await edit((rows) => rows.filter((item) => 'abLg'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: seconds } : item)));
        take('b');
        await pass(1000);
        take('L');
        await pass(40_000);
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual(['fallback', 'DECKLINK L', '18']);
    });
    for (const gap of [0, 10, 20, 40, 60, 80, 200]) it(`STOP, ${gap} ms later a refused live row, and the operator skips it: no badge stays`, async () => {
        await setUp('N');
        press('STOP');
        await pass(gap);
        take('N');
        await pass(3000);
        void aether.advanceNext(false);
        await pass(5000);
        expect([engine.onAir, engine.live, engine.badge, aether.isCasparPlaying.value], engine.log.join(', ')).toEqual(['', '', 'none', false]);
    });
    // Only the badge of the live row itself may stay. An Aether that opens again does not know the row.
    for (const how of ['the way back without a connection', 'an engine that is new', 'an Aether that opens again'] as const) for (const over of ['the button', 'L'] as const) it(`${how}, over ${over}, and then b ends: its badge does not stay`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 30_000);
        await edit((rows) => rows.filter((item) => 'abL'.includes(item.id)).sort((x, y) => 'Lab'.indexOf(x.id) - 'Lab'.indexOf(y.id)));
        take('b');
        await pass(1000);
        await studio();
        if (over === 'L') take('L'); else void aether.casparPlayoutService.cutToLive!();
        await pass(2000);
        expect(engine.live).toBe(over === 'L' ? 'DECKLINK L' : 'STUDIO');
        if (how === 'an Aether that opens again') { await connected(); await edit(() => edited!); }
        else {
            if (how === 'an engine that is new') aether.casparPlayoutService.handleProcessStateEvent!({ state: 'crashed', exitCode: 1 } as any);
            aether.isCasparConnected.value = false;
            if (how === 'the way back without a connection' && over === 'the button') void aether.casparPlayoutService.returnFromLive!();
            await pass(500);
            void aether.casparPlayoutService.connect();
        }
        await pass(45_000);
        expect([engine.onAir, engine.badge], engine.log.join(', ')).toEqual(['fallback', over === 'the button' ? '' : how !== 'an Aether that opens again' ? '18' : 'none']);
    });
    for (const marked of ['', 'N']) it(`L was taken over b, its time ends, and the last row is ${marked ? 'marked' : 'refused'}: b goes on with its badge`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 30_000);
        await edit((rows) => rows.filter((item) => 'abLN'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item.id === marked ? { ...item, ingestorStatus: 'error' } : item)));
        take('b');
        await pass(1000);
        take('L');
        await pass(10_000);
        const isLeftUp = !!marked;
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual(['b', isLeftUp ? 'DECKLINK L' : '', isLeftUp ? '18' : '12']);
        // b is the row on air again, so L comes after it in its turn. Then nothing is left, and L stays up.
        expect(aether.__forkTestHooks.state().currentKey).toBe(isLeftUp ? 'L' : 'b');
        const at = engine.log.length;
        await pass(60_000);
        expect(engine.log.slice(at).filter((line) => line === 'PLAY 1-20 DECKLINK L')).toHaveLength(isLeftUp ? 0 : 1);
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual(['fallback', 'DECKLINK L', '18']);
    });
    it('the live row that comes again after b, and the last row that is refused again: it does not go round', async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 600_000 : 30_000);
        await edit((rows) => rows.filter((item) => 'abLN'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
        take('b');
        await pass(1000);
        engine.log = [];
        take('L');
        await pass(150_000);
        expect(engine.log.filter(isShown)).toEqual(['PLAY 1-20 DECKLINK L', 'PLAY 1-20 DECKLINK N', '-- fallback', 'PLAY 1-20 DECKLINK L']);
        // N is marked by now, and nothing takes L off: it stays up over the fallback, as any live row at the end.
        expect([engine.onAir, engine.live, engine.badge, aether.__forkTestHooks.state().currentKey]).toEqual(['fallback', 'DECKLINK L', '18', 'L']);
    });
    for (const after of [0, 10, 20, 30, 40, 60, 100]) it(`a marked last row is taken ${after} ms after the cut from b to c: c keeps its badge`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 13_000);
        await edit((rows) => rows.filter((item) => 'abcg'.includes(item.id)).map((item) => (item.id === 'g' ? { ...item, ingestorStatus: 'error' } : item)));
        take('b');
        await pass(1000);
        await until(() => engine.onAir === 'c');
        await pass(after);
        take('g');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'c', live: '', badge: '8', row: 'c' });
        await pass(15_000);
        expect([engine.onAir, engine.badge], engine.log.join(', ')).toEqual(['fallback', 'none']);
    });
    for (const after of [100, 140, 180, 250]) it(`a marked last row is taken ${after} ms after a take of b: b keeps its badge`, async () => {
        await setUp('a');
        await edit((rows) => rows.filter((item) => 'abg'.includes(item.id)).map((item) => (item.id === 'g' ? { ...item, ingestorStatus: 'error' } : item)));
        await pass(300);
        take('b');
        await pass(after);
        take('g');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'b', live: '', badge: '12', row: 'b' });
    });
    it('the rating of L is changed while L is on air: at the end the new one stays', async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 12_000);
        await edit((rows) => rows.filter((item) => 'abL'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
        take('b');
        await pass(1000);
        take('L');
        await pass(2000);
        const { useRundownStore } = await import('../../stores/rundown');
        const store = useRundownStore();
        store.updateItem('L', { complianceRating: '12' } as any);
        void aether.casparPlayoutService.applyComplianceForItem!(store.playlists[0]!.items.find((item) => item.id === 'L') as any);
        await pass(30_000);
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual(['fallback', 'DECKLINK L', '12']);
    });
    it('L stayed up at the end, and the source of the Live button is refused: L comes back', async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 8000);
        await edit((rows) => rows.filter((item) => 'abL'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
        take('b');
        await pass(1000);
        take('L');
        await pass(15_000);
        expect([engine.live, engine.badge], engine.log.join(', ')).toEqual(['DECKLINK L', '18']);
        await studio();
        engine.refusedLive = 'STUDIO';
        void aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(3000);
        expect([engine.onAir, engine.live, engine.badge], engine.log.join(', ')).toEqual(['fallback', 'DECKLINK L', '18']);
    });
    describe('a live row stays up after its time', () => {
        /** The engine shows its fallback under it. */
        const held = async () => {
            await setUp('b');
            engine.clipMs = (row) => (row === 'fallback' ? 600_000 : 12_000);
            await edit((rows) => rows.filter((item) => 'abL'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
            take('b');
            await pass(1000);
            take('L');
            await pass(20_000);
            expect([engine.onAir, engine.live, engine.badge, aether.isCasparPlaying.value, aether.__forkTestHooks.state().currentKey], engine.log.join(', ')).toEqual(['fallback', 'DECKLINK L', '18', true, 'L']);
            engine.log = [];
        };
        const onScreen = () => aether.__forkTestHooks.state().currentKey;
        it('a row that is added under it waits for a take', async () => {
            await held();
            await edit(() => [...edited!, ROWS().find((item) => item.id === 'c')!]);
            await pass(60_000);
            expect(engine.log.filter(isShown)).toEqual([]);
            expect([engine.live, engine.badge, onScreen()]).toEqual(['DECKLINK L', '18', 'L']);
            take('c');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'c', live: '', badge: '8', row: 'c' });
        });
        it('its clock counts down to zero once, and stays empty', async () => {
            hasClock = true;
            await setUp('b');
            await edit((rows) => rows.filter((item) => 'abL'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: 5 } : item)));
            const { useRundownStore } = await import('../../stores/rundown');
            const store = useRundownStore();
            take('L');
            await pass(500);
            const seen: string[] = [];
            for (let at = 0; at < 30_000; at += 100) {
                if (seen.at(-1) !== store.playbackCountdownStr) seen.push(store.playbackCountdownStr);
                await pass(100);
            }
            expect(seen).toEqual(['-00:05', '-00:04', '-00:03', '-00:02', '-00:01', '']);
            expect([engine.live, onScreen()]).toEqual(['DECKLINK L', 'L']);
        });
        it('the connection is lost and comes back: L goes on, and is not sent again', async () => {
            await held();
            await edit(() => [...edited!, ROWS().find((item) => item.id === 'c')!]);
            aether.isCasparConnected.value = false;
            await pass(500);
            void aether.casparPlayoutService.connect();
            await pass(60_000);
            expect(engine.log.filter(isShown)).toEqual([]);
            expect([engine.live, engine.badge, onScreen()]).toEqual(['DECKLINK L', '18', 'L']);
        });
        for (const isClean of [true, false]) it(`Aether ${isClean ? 'closes' : 'crashes'} and opens again: nothing comes by itself`, async () => {
            await held();
            await edit(() => [...edited!, ROWS().find((item) => item.id === 'c')!]);
            await pass(1000);
            const { context } = checkpoints.at(-1)!;
            expect(context.onAir.uuid).toBe('L');
            boot = {
                previousHandled: false, crashLoop: false, previousSession: { clean: isClean },
                previousCheckpoint: { writtenAtMs: Date.now(), onAir: { ...context.onAir, positionMs: 20_000, paused: false }, graphics: context.graphics },
            };
            const rows = edited!;
            aether.isCasparConnected.value = false;
            await open();
            const { useRundownStore } = await import('../../stores/rundown');
            useRundownStore().playlists[0]!.items = rows;
            void aether.casparPlayoutService.connect();
            await pass(60_000);
            expect(engine.log.filter(isShown)).toEqual([]);
            expect([engine.live, engine.badge]).toEqual(['DECKLINK L', '18']);
        });
        it('the engine starts again: L comes back, and stays', async () => {
            await held();
            engine.crash();
            aether.casparPlayoutService.handleProcessStateEvent!({ state: 'crashed', exitCode: 1 } as any);
            aether.isCasparConnected.value = false;
            await pass(500);
            engine.isDown = false;
            aether.__forkTestHooks.engineInstanceChanged('test');
            void aether.casparPlayoutService.connect();
            await pass(60_000);
            expect(engine.log.filter(isShown)).toEqual(['PLAY 1-20 DECKLINK L']);
            expect([engine.live, engine.badge, onScreen()]).toEqual(['DECKLINK L', '18', 'L']);
        });
    });
    it('Live over b, the last row is refused, Skip, and the way back: b keeps its row and its badge', async () => {
        await setUp('g');
        engine.clipMs = (row) => (row === 'fallback' ? 60_000 : 30_000);
        await edit((rows) => rows.filter((item) => 'abg'.includes(item.id)));
        await studio();
        take('b');
        await pass(1000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        take('g');
        await pass(2000);
        void aether.advanceNext(false);
        await pass(2000);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(2000);
        expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'b', live: '', badge: '12', row: 'b' });
        await pass(40_000);
        expect([engine.onAir, engine.badge, aether.isCasparPlaying.value], engine.log.join(', ')).toEqual(['fallback', 'none', false]);
    });
    for (const seconds of [600, 5]) it(`b ended under L (${seconds} s), Live, a marked last row, and the way back: the screen does not say that it plays`, async () => {
        await setUp('b');
        engine.clipMs = (row) => (row === 'fallback' ? 600_000 : 8000);
        await edit((rows) => rows.filter((item) => 'abLg'.includes(item.id)).map((item) => (item.id === 'L' ? { ...item, plannedDuration: seconds } : item.id === 'g' ? { ...item, ingestorStatus: 'error' } : item)));
        await studio();
        take('b');
        await pass(1000);
        take('L');
        await pass(12_000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        take('g');
        await pass(1000);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(10_000);
        expect(now(), engine.log.join(', ')).toMatchObject({ clip: 'fallback', live: '', badge: 'none', row: null });
        expect(aether.isCasparPlaying.value).toBe(false);
    });
    it('without a fallback it ends as before', async () => {
        await setUp('N');
        engine.hasFallback = false;
        void aether.readForkFallbackArmed();
        await watch(30_000);
        expect([engine.onAir, engine.live, engine.log.includes('CLEAR 1-10')], engine.log.join(', ')).toEqual(['', '', true]);
    });
    it('STOP takes the fallback off too', async () => {
        await setUp('b');
        await watch(20_000);
        expect(engine.onAir).toBe('fallback');
        press('STOP');
        await pass(1000);
        expect([engine.onAir, engine.live]).toEqual(['', '']);
    });
});

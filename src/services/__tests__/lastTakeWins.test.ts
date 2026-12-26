// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ForkEngine, seeded } from './forkEngine';

/**
 * The last take wins, whatever happens around it: a live row before or after it, the end of the
 * row on air, a connection that is still being made, a report of the engine that comes late.
 */
let engine: ForkEngine;
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn((cmd: string, args?: any) => engine.invoke(cmd, args)) }));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async () => () => {}),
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
let rows = ROWS;
const take = (id: string) => {
    const items = rows();
    aether.casparPlayoutService.play(items, items.findIndex((item) => item.id === id)).catch(() => {});
};
const press = (id: string) => { if (id === 'STOP') void aether.casparPlayoutService.stop(); else take(id); };
/** Everything the viewer and the operator see. */
const now = () => ({
    clip: engine.onAir, live: engine.live, queue: engine.queue, badge: engine.badge, row: aether.__forkTestHooks.state().currentKey,
});
const onlyClip = (id: string) => ({ clip: id, live: '', queue: BEHIND[id], badge: ROWS().find((item) => item.id === id).complianceRating, row: id });
const onlyLive = (id: string) => ({ live: `DECKLINK ${id}`, queue: '', badge: ROWS().find((item) => item.id === id).complianceRating, row: id });
/** What the viewer has of a live row, whatever row Aether shows. */
const up = (id: string) => { const { row: _row, ...seen } = onlyLive(id); return { clip: '', ...seen }; };
const right = (id: string) => (id === id.toUpperCase() ? onlyLive(id) : onlyClip(id));

async function open() {
    vi.resetModules();
    aether = await import('../caspar');
    const { useRundownStore } = await import('../../stores/rundown');
    const store = useRundownStore();
    vi.spyOn(store, 'startPlaybackProgressTimer').mockImplementation(() => {});
    store.playlists[0]!.items = rows();
    engine.tell = (report) => aether.__forkTestHooks.handleEngineEvent(report);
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
    rows = ROWS;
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
    it('the clip under a live row goes off once the live row is up, and is not touched before', async () => {
        engine.hasFallback = true;
        await onAir('a');
        take('L');
        await pass(300);
        expect(now()).toMatchObject({ ...onlyLive('L'), clip: 'a' });
        await pass(700);
        expect(now()).toMatchObject({ ...onlyLive('L'), clip: '' });
    });
    it('a clip taken right after a live row is not cleared with the one before it', async () => {
        await onAir('a');
        take('L');
        await pass(450);
        take('d');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
        expect(engine.log).not.toContain('CLEAR 1-10');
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
    for (let gap = 0; gap <= 200; gap += 8) it(`told after ${gap} ms: the row comes back`, async () => {
        await onAir('a');
        engine.crash();
        await pass(3000);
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
        // The operator sees which row failed; what is on air stays as it was.
        expect(now(), engine.log.join(', ')).toMatchObject(from === 'a' ? right('a') : up('M'));
    });
    for (const [refused, format] of [['another input', 'DECKLINK N'], ['the same input', 'DECKLINK M FORMAT 720p5000']] as const) {
        it(`a live row that is refused after a live row, ${refused}: the first one stays`, async () => {
            engine.refusedLive = format;
            rows = () => ROWS().map((item) => (item.id === 'N' ? { ...item, path: format } : item));
            await onAir('M');
            await pass(1000);
            take('N');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject({ ...up('M'), clip: '' });
            take('f');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
        });
    }
    it('a live row taken again, and its source is gone: the next clip follows, not black', async () => {
        await onAir('L');
        await pass(1000);
        engine.refusedLive = 'DECKLINK L';
        take('L');
        await pass(4000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
    });
    it('a timed live row runs into one that is refused: it stays until the next clip is up', async () => {
        rows = () => ROWS().map((item) => (item.id === 'M' ? { ...item, plannedDuration: 5 } : item));
        engine.refusedLive = 'DECKLINK N';
        await onAir('M');
        for (let ms = 0; ms < 8000; ms += 20) {
            await pass(20);
            expect(engine.live || engine.onAir, engine.log.join(', ')).not.toBe('');
            if (engine.live) expect(engine.live).toBe('DECKLINK M');
        }
        expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
    });
    for (const gap of [0, 20, 60, 150, 400]) {
        it(`a clip that is not there, ${gap} ms after a STOP over a live row: nothing goes on air`, async () => {
            rows = () => ROWS().map((item) => (item.id === 'M' ? { ...item, plannedDuration: 8 } : item));
            engine.missingRow = 'd';
            await onAir('M');
            press('STOP');
            await pass(gap);
            take('d');
            await pass(20_000);
            expect(now(), engine.log.join(', ')).toMatchObject({ clip: '', live: '', queue: '' });
        });
        it(`a clip that is not there, ${gap} ms after a live row over a live row: that one is up`, async () => {
            rows = () => ROWS().map((item) => (item.id === 'M' ? { ...item, plannedDuration: 8 } : item));
            engine.missingRow = 'd';
            engine.liveMs = 300;
            await onAir('M');
            take('N');
            await pass(gap);
            take('d');
            await pass(20_000);
            expect([up('M'), up('N')], engine.log.join(', ')).toContainEqual({ live: engine.live, queue: engine.queue, badge: engine.badge, clip: engine.onAir });
        });
        it(`a clip that is not there, ${gap} ms after a live row over a clip`, async () => {
            engine.missingRow = 'd';
            engine.liveMs = 300;
            await onAir('a');
            take('N');
            await pass(gap);
            take('d');
            await pass(3000);
            const { row: _row, ...seen } = now();
            expect([onlyClip('a'), up('N')].map(({ row: _r, ...rest }: any) => rest), engine.log.join(', ')).toContainEqual(seen);
        });
    }
    for (const startMs of [80, 400, 2500]) for (const gap of [0, 40, 60, 100, 140, 300, 460]) {
        it(`a clip that is not there, ${gap} ms after a good one over a live row (first frame after ${startMs} ms)`, async () => {
            engine.missingRow = 'd';
            engine.hasFallback = true;
            engine.startMs = startMs;
            await onAir('L');
            await pass(1000);
            take('b');
            await pass(gap);
            take('d');
            await pass(8000);
            // Too early for the good one to be sent, the live row stays. Never black.
            const { row: _row, ...seen } = now();
            expect([up('L'), (({ row: _r, ...rest }) => rest)(onlyClip('b'))], engine.log.join(', ')).toContainEqual(seen);
            if (gap >= 100) expect(seen.clip).toBe('b');
        });
    }
    it('a live row right after two takes of the same clip has its own rating', async () => {
        for (const gap of [20, 40, 60, 90]) {
            await onAir('M');
            engine.startMs = 120;
            take('b');
            await pass(gap);
            take('b');
            await pass(gap / 2);
            take('L');
            await pass(4000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('L'));
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
            engine = new ForkEngine();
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

describe('the Live button', () => {
    const studio = async (from: string) => {
        await onAir(from);
        const { useSettingsStore } = await import('../../stores/settings');
        useSettingsStore().updateSettings({ liveInputSourceName: 'STUDIO' });
    };
    for (const gap of [0, 10, 20, 40, 60, 90]) it(`${gap} ms after a take over a live row`, async () => {
        await studio('L');
        take('d');
        await pass(gap);
        void aether.casparPlayoutService.cutToLive!();
        await pass(3000);
        expect(engine.live, engine.log.join(', ')).toBe('STUDIO');
    });
    it('over a live row and back: the live row is up again', async () => {
        await studio('M');
        await pass(1000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        expect(engine.live).toBe('STUDIO');
        void aether.casparPlayoutService.returnFromLive!();
        await pass(1000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
    });
    it('over a live row, back, and the input of the row is gone: the next row that plays', async () => {
        await studio('L');
        await pass(1000);
        void aether.casparPlayoutService.cutToLive!();
        await pass(1000);
        engine.refusedLive = 'DECKLINK L';
        void aether.casparPlayoutService.returnFromLive!();
        await pass(4000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
    });
    it('over a live row, and its source is refused: the live row stays', async () => {
        await studio('M');
        await pass(1000);
        engine.refusedLive = 'STUDIO';
        aether.casparPlayoutService.cutToLive!().catch(() => {});
        await pass(4000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('M'));
        expect(aether.isLiveActive.value).toBe(false);
    });
    const button = async (name: 'cutToLive' | 'returnFromLive') => {
        aether.casparPlayoutService[name]!().catch(() => {});
        await pass(1000);
    };
    for (const hasFallback of [false, true]) for (const from of ['a', 'M', 'then L'] as const) {
        it(`and a clip that is not there (${from}${hasFallback ? ', with a fallback' : ''}): the button's source stays`, async () => {
            engine.hasFallback = hasFallback;
            engine.missingRow = 'd';
            await studio('a');
            if (from === 'M') take('M');
            await pass(1000);
            await button('cutToLive');
            if (from === 'then L') take('L');
            await pass(1000);
            take('d');
            await pass(6000);
            expect(engine.live, engine.log.join(', ')).toBe(from === 'then L' ? 'DECKLINK L' : 'STUDIO');
            expect(aether.isLiveActive.value).toBe(from !== 'then L');
            take('f');
            await pass(3000);
            expect(now(), engine.log.join(', ')).toMatchObject(right('f'));
            expect(aether.isLiveActive.value).toBe(false);
        });
    }
    for (const input of ['opens', 'is refused'] as const) for (const [liveMs, startMs] of [[0, 80], [0, 300], [300, 80], [300, 300]] as const) {
        it(`back, right after a take over a live row: the take is up, alone (M ${input}, ${liveMs} ms, first frame ${startMs} ms)`, async () => {
            for (let gap = 0; gap <= 420; gap += 20) {
                engine = new ForkEngine();
                engine.liveMs = liveMs;
                engine.startMs = startMs;
                await studio('M');
                await pass(1000);
                await button('cutToLive');
                if (input === 'is refused') engine.refusedLive = 'DECKLINK M';
                take('d');
                await pass(gap);
                if (aether.isLiveActive.value) aether.casparPlayoutService.returnFromLive!().catch(() => {});
                await pass(3000);
                expect(now(), `${gap}: ${engine.log.join(', ')}`).toMatchObject(right('d'));
                take('f');
                await pass(3000);
                expect(now(), `${gap}: ${engine.log.join(', ')}`).toMatchObject(right('f'));
                aether.isCasparConnected.value = false;
                vi.clearAllTimers();
            }
        });
    }
    it('right after a STOP: its source is up, and the next takes take it off', async () => {
        for (let gap = 0; gap <= 120; gap += 6) {
            engine = new ForkEngine();
            engine.random = seeded(gap + 1);
            await studio('a');
            press('STOP');
            await pass(gap);
            await button('cutToLive');
            await pass(1000);
            expect([engine.live, aether.isLiveActive.value], `${gap}: ${engine.log.join(', ')}`).toEqual(['STUDIO', true]);
            for (const id of ['a', 'f']) {
                take(id);
                await pass(3000);
                expect(now(), `${gap}: ${engine.log.join(', ')}`).toMatchObject(right(id));
                expect(aether.isLiveActive.value).toBe(false);
            }
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
    });
    it('and an engine that starts again: the button is off', async () => {
        await studio('a');
        press('STOP');
        await pass(2000);
        await button('cutToLive');
        engine.crash();
        engine.isDown = false;
        aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(3000);
        expect(aether.isLiveActive.value).toBe(false);
        take('d');
        await pass(3000);
        expect(now(), engine.log.join(', ')).toMatchObject(right('d'));
    });
    for (const id of ['d', 'L'] as const) it(`and ${id} from a slow disk: no black between`, async () => {
        await studio('a');
        take('M');
        await pass(1000);
        await button('cutToLive');
        engine.prepareMs = 1000;
        take(id);
        for (let ms = 0; ms < 8000; ms += 10) {
            await pass(10);
            // The same input opens once, and another one opens over the one before it.
            expect(engine.live || engine.onAir, engine.log.join(', ')).not.toBe('');
        }
        expect(now(), engine.log.join(', ')).toMatchObject(right(id));
    });
    for (const failed of ['d', 'N'] as const) it(`over a live row, after a take of ${failed} that failed, and back: the live row`, async () => {
        engine.missingRow = 'd';
        engine.refusedLive = 'DECKLINK N';
        await studio('a');
        take('M');
        await pass(1000);
        take(failed);
        await pass(3000);
        await button('cutToLive');
        expect(engine.live).toBe('STUDIO');
        await button('returnFromLive');
        await pass(2000);
        expect(now(), engine.log.join(', ')).toMatchObject(up('M'));
    });
    it('over a live row, a live row that is refused, and back: the first one with its rating', async () => {
        engine.refusedLive = 'DECKLINK N';
        await studio('M');
        await pass(1000);
        await button('cutToLive');
        take('N');
        await pass(3000);
        expect(engine.live, engine.log.join(', ')).toBe('STUDIO');
        await button('returnFromLive');
        await pass(2000);
        expect(now(), engine.log.join(', ')).toMatchObject(up('M'));
    });
    describe('over a clip', () => {
        beforeEach(() => studio('a'));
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
                expect(now(), engine.log.join(', ')).toMatchObject({ ...right('d'), live: 'STUDIO' });
            });
        }
        it('over a clip and back: the clip and its queue go on', async () => {
            void aether.casparPlayoutService.cutToLive!();
            await pass(1000);
            expect(now()).toMatchObject({ ...right('a'), live: 'STUDIO' });
            void aether.casparPlayoutService.returnFromLive!();
            await pass(1000);
            expect(now()).toMatchObject(right('a'));
        });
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
            if (random() < 0.3) engine.eventMs = () => 100 + random() * 500;
            const keys = Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(random, KEYS));
            keys.push(pick(random, KEYS));
            for (const key of keys) {
                press(key);
                await pass(random() < 0.3 ? 0 : random() * 250);
            }
            await pass(6000);
            const want = keys.at(-1) === 'STOP' ? { clip: '', live: '', queue: '', row: null } : right(keys.at(-1)!);
            const is = now() as Record<string, unknown>;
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
            const { useSettingsStore } = await import('../../stores/settings');
            useSettingsStore().updateSettings({ liveInputSourceName: 'STUDIO' });
            take('a');
            await pass(2000);
            engine.random = random;
            Object.assign(engine, { missingRow: 'd', refusedLive: 'DECKLINK N', startMs: 40 + random() * 400, liveMs: random() < 0.5 ? 0 : random() * 400 });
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
                !is.live && rating && is.queue !== BEHIND[seen] && `queue ${is.queue} behind ${seen}`,
                (is.live === 'STUDIO') !== aether.isLiveActive.value && `button ${aether.isLiveActive.value} on ${seen}`,
            ];
            // Whatever happened, the next good take is up alone.
            take('f');
            await pass(3000);
            bad.push(...Object.entries(right('f')).filter(([name, value]) => (now() as any)[name] !== value).map(([name]) => `then f: ${name} ${(now() as any)[name]}`));
            if (aether.isLiveActive.value) bad.push('then f: button');
            bad.splice(0, bad.length, ...bad.filter(Boolean));
            if (bad.length) wrong.push(`#${seed} ${keys.join(' ')}: ${bad.join('; ')} | ${engine.log.join(', ')}`);
            aether.isCasparConnected.value = false;
            vi.clearAllTimers();
        }
        if (process.env.TAKES) process.stdout.write(`\n${wrong.length} faulty wrong of ${RUNS / 3}\n${wrong.slice(0, 6).join('\n')}\n`);
        expect(wrong.slice(0, 5)).toEqual([]);
    }, 300_000);
});

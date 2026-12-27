// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ForkEngine } from './forkEngine';

/** PLAY, Retry and Skip across two playlists: what is on air stays until the new row is there. */
let engine: ForkEngine;
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn((cmd: string, args?: any) => engine.invoke(cmd, args)) }));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async () => () => {}),
    emit: vi.fn().mockResolvedValue(undefined),
}));

let aether: typeof import('../caspar');
let playing: typeof import('../playRow');
let store: any;
const row = (id: string, rating: string, extra: Record<string, unknown> = {}) => ({
    id, playoutvueId: `asset-${id}`, type: 'video', filename: `${id}.mp4`, path: `D:/media/${id}.mp4`,
    duration_ms: 60_000, trim_in_ms: 0, trim_out_ms: 60_000, ingestorStatus: 'ready', complianceRating: rating, ...extra,
}) as any;
const live = (id: string, rating: string, plannedDuration: number) => row(id, rating, { type: 'live', path: `DECKLINK ${id}`, duration_ms: 0, plannedDuration, trim_out_ms: 0 });
/** What the first row of the other playlist can be. */
const FIRST: Record<string, any> = {
    'a clip': row('f', '18'),
    'a file that is not there': row('g', '12'),
    'a refused live row': live('N', '8', 600),
    'a marked row': row('e', '16', { ingestorStatus: 'error' }),
};

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Until `ms` are over: how long the output was black. */
async function black(ms: number): Promise<number> {
    let sum = 0;
    for (let at = 0; at < ms; at += 5) {
        await pass(5);
        if (!engine.picture && !engine.live) sum += 5;
    }
    return sum;
}
/** The picture, the badge, and what the screen says. */
const now = () => ({
    clip: engine.picture, live: engine.live, badge: engine.badge,
    playlist: store.onAirPlaylist?.name, row: store.onAirPlaylist?.items[store.onAirPlaylist.currentPlayingIndex]?.id, playing: aether.isCasparPlaying.value,
});
/** The rows of a playlist that the screen shows as on air. */
const marks = () => store.playlists.filter((list: any) => list.currentPlayingIndex >= 0).map((list: any) => list.name);

async function start(first: any[], second: any[], index: number) {
    vi.resetModules();
    aether = await import('../caspar');
    playing = await import('../playRow');
    store = (await import('../../stores/rundown')).useRundownStore();
    vi.spyOn(store, 'startPlaybackProgressTimer').mockImplementation(() => {});
    (await import('../playout')).registerPlayoutAdvanceListener((id) => store.setOnAirPlayingItemById(id));
    store.createPlaylist();
    Object.assign(store.playlists[0], { name: 'one', items: first });
    Object.assign(store.playlists[1], { name: 'two', items: second });
    store.activePlaylistId = store.playlists[0].id;
    engine.tell = (report) => aether.__forkTestHooks.handleEngineEvent(report);
    void aether.casparPlayoutService.connect();
    await pass(3000);
    void playing.playRow(index);
    await pass(1500);
}
/** The operator opens the other tab and presses PLAY. */
const playTwo = (index = 0) => {
    store.activePlaylistId = store.playlists[1].id;
    void playing.playRow(index);
};

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    setActivePinia(createPinia());
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    engine = new ForkEngine();
    Object.assign(engine, { hasFallback: true, missingRow: 'g', refusedLive: 'DECKLINK N', fallbackMs: 60 });
});
afterEach(() => {
    aether.isCasparConnected.value = false;
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('PLAY of another playlist is never black', () => {
    const STATES = {
        'a clip': { rows: [row('a', '16'), row('b', '12'), row('c', '8')], over: 'b' },
        'a live row': { rows: [row('b', '12'), live('L', '18', 600)], over: 'L' },
        'a live row that stays up after its time': { rows: [row('b', '12'), live('L', '18', 3)], over: 'L' },
        'the source of the Live button': { rows: [row('a', '16'), row('b', '12'), row('c', '8')], over: 'button' },
        'the fallback, after the end': { rows: [row('a', '16'), row('b', '12')], over: '' },
    };
    for (const [name, { rows, over }] of Object.entries(STATES)) for (const [what, first] of Object.entries(FIRST)) it(`${name} is on air, the first row is ${what}`, async () => {
        const isClipOn = over === 'b' || over === 'button';
        engine.clipMs = (id) => (id === 'fallback' ? 600_000 : id === 'b' && !isClipOn ? 5000 : 60_000);
        await start(rows, [first, row('d', 'k')], over === 'L' ? 0 : 1);
        if (over === 'L') void playing.playRow(1);
        if (over === 'button') {
            (await import('../../stores/settings')).useSettingsStore().updateSettings({ liveInputSourceName: 'STUDIO' });
            void aether.casparPlayoutService.cutToLive!();
        }
        await pass(12_000);
        const was = { picture: engine.picture, live: engine.live };
        expect(was).toEqual({ picture: isClipOn ? 'b' : 'fallback', live: over === 'L' ? 'DECKLINK L' : over === 'button' ? 'STUDIO' : '' });
        engine.log = [];
        playTwo();
        expect(await black(6000), engine.log.join(', ')).toBe(0);
        expect(engine.log).not.toContain('CLEAR 1-10');
        if (what === 'a clip' || what === 'a marked row') {
            const id = what === 'a clip' ? 'f' : 'd';
            expect(now()).toEqual({ clip: id, live: '', badge: id === 'f' ? '18' : 'k', playlist: 'two', row: id, playing: true });
            expect(marks()).toEqual(['two']);
            return;
        }
        // It cannot play: what was on air is still there, with its own badge.
        expect(aether.manualTakeFailure.value?.itemId).toBe(first.id);
        expect(engine.picture).toBe(was.picture);
        const isLiveLeft = !!was.live && what === 'a file that is not there';
        expect(engine.live).toBe(isLiveLeft ? was.live : '');
        expect(engine.badge).toBe(isLiveLeft ? (over === 'L' ? '18' : '') : isClipOn ? '12' : 'none');
        if (isClipOn) {
            expect(now()).toMatchObject({ playlist: 'one', row: 'b', playing: true });
            expect(marks()).toEqual(['one']);
        }
    });
});

describe('a PLAY of the second playlist failed, and b of the first one goes on', () => {
    const ONE = () => [row('a', '16'), row('b', '12'), row('c', '8')];
    const fail = async (second: any[]) => {
        engine.clipMs = (id) => (id === 'b' ? 20_000 : 60_000);
        await start(ONE(), second, 1);
        playTwo();
        await pass(3000);
        expect(now()).toEqual({ clip: 'b', live: '', badge: '12', playlist: 'one', row: 'b', playing: true });
        expect(marks()).toEqual(['one']);
        engine.log = [];
    };
    it('after b comes the next row of the first one', async () => {
        await fail([row('g', '12'), row('d', 'k')]);
        expect(engine.queue).toBe('c');
        expect(await black(20_000)).toBe(0);
        expect(now()).toMatchObject({ clip: 'c', badge: '8', playlist: 'one', row: 'c' });
        expect(engine.log).not.toContain('PLAY 1-10');
    });
    it('Skip plays the row after the failed one, in the second one', async () => {
        await fail([row('g', '12'), row('e', '16', { ingestorStatus: 'error' }), row('d', 'k')]);
        // Also when another tab is open.
        store.activePlaylistId = store.playlists[0].id;
        void playing.skipFailedTake();
        expect(await black(3000)).toBe(0);
        expect(now()).toMatchObject({ clip: 'd', badge: 'k', playlist: 'two', row: 'd' });
        expect(marks()).toEqual(['two']);
        expect(aether.manualTakeFailure.value).toBeNull();
    });
    it('Skip with nothing after the failed one: b goes on, and then c', async () => {
        await fail([row('g', '12')]);
        void playing.skipFailedTake();
        await pass(3000);
        expect(now()).toMatchObject({ clip: 'b', playlist: 'one', row: 'b' });
        expect(aether.manualTakeFailure.value).toBeNull();
        await pass(20_000);
        expect(now()).toMatchObject({ clip: 'c', playlist: 'one', row: 'c' });
    });
    it('Retry plays the failed row, in the second one', async () => {
        await fail([row('g', '12'), row('d', 'k')]);
        engine.missingRow = '';
        store.updateItem('g', { ingestorStatus: 'ready' });
        void playing.retryFailedTake();
        expect(await black(3000)).toBe(0);
        expect(now()).toMatchObject({ clip: 'g', badge: '12', playlist: 'two', row: 'g' });
        expect(engine.queue).toBe('d');
        expect(marks()).toEqual(['two']);
    });
});

it('PLAY of the second playlist while the connection is away: b plays on, and the row comes when it is back', async () => {
    await start([row('a', '16'), row('b', '12'), row('c', '8')], [row('f', '18')], 1);
    aether.isCasparConnected.value = false;
    engine.isDown = true;
    playTwo();
    expect(await black(20_000)).toBe(0);
    expect([engine.picture, engine.badge]).toEqual(['b', '12']);
    engine.isDown = false;
    expect(await black(10_000)).toBe(0);
    expect(now()).toEqual({ clip: 'f', live: '', badge: '18', playlist: 'two', row: 'f', playing: true });
    expect(marks()).toEqual(['two']);
});

describe('nothing of the second playlist can play, and a live row of the first one is on air', () => {
    const LISTS = {
        'a marked row': { second: [FIRST['a marked row']], hasSkip: false },
        'a file that is not there, and Skip': { second: [FIRST['a file that is not there']], hasSkip: true },
        'a file that is not there, a marked row, and Skip': { second: [FIRST['a file that is not there'], FIRST['a marked row']], hasSkip: true },
    };
    for (const [what, { second, hasSkip }] of Object.entries(LISTS)) for (const isOver of [true, false]) it(`${what}, ${isOver ? 'the clip under it ended' : 'a clip plays under it'}: it stays, in its own playlist`, async () => {
        engine.clipMs = (id) => (id === 'b' && isOver ? 5000 : 60_000);
        await start([row('b', '12'), live('L', '18', 600)], second, 0);
        void playing.playRow(1);
        await pass(8000);
        const isRight = () => {
            expect(now()).toEqual({ clip: isOver ? 'fallback' : 'b', live: 'DECKLINK L', badge: '18', playlist: 'one', row: 'L', playing: true });
            expect(marks()).toEqual(['one']);
        };
        playTwo();
        expect(await black(3000)).toBe(0);
        if (hasSkip) {
            void playing.skipFailedTake();
            expect(await black(3000)).toBe(0);
        }
        isRight();
        // The Live button, and the way back.
        (await import('../../stores/settings')).useSettingsStore().updateSettings({ liveInputSourceName: 'STUDIO' });
        void aether.casparPlayoutService.cutToLive!();
        await pass(2000);
        expect(engine.live).toBe('STUDIO');
        void aether.casparPlayoutService.returnFromLive!();
        await pass(3000);
        isRight();
    });
});

describe('PLAY fails with an error', () => {
    const failWith = async (meanwhile: () => void = () => {}) => {
        const play = vi.spyOn(aether.casparPlayoutService, 'play').mockImplementationOnce(async () => {
            await pass(0);
            meanwhile();
            throw new Error('no connection');
        });
        playTwo();
        await pass(500);
        play.mockRestore();
    };
    beforeEach(async () => {
        await start([row('a', '16'), row('b', '12'), row('c', '8')], [row('f', '18')], 1);
    });
    it('the screen goes on showing b, in its own playlist', async () => {
        await failWith();
        expect(now()).toMatchObject({ clip: 'b', playlist: 'one', row: 'b', playing: true });
        expect(marks()).toEqual(['one']);
    });
    it('not over a STOP of the operator', async () => {
        await failWith(() => store.clearOnAirState());
        expect(store.onAirPlaylistId).toBeNull();
    });
    it('not over a newer PLAY', async () => {
        await failWith(() => { store.activePlaylistId = store.playlists[0].id; void playing.playRow(2); });
        await pass(2000);
        expect(now()).toMatchObject({ clip: 'c', playlist: 'one', row: 'c' });
    });
    it('nothing was on air: the screen says so', async () => {
        void aether.casparPlayoutService.stop();
        await pass(1000);
        store.clearOnAirState();
        await failWith();
        expect(store.onAirPlaylistId).toBeNull();
        expect(marks()).toEqual([]);
    });
});

for (const mode of ['fork', 'stock'] as const) it(`${mode} mode: a STOP comes before another playlist only on the stock engine`, async () => {
    await start([row('a', '16'), row('b', '12')], [row('f', '18')], 1);
    aether.engineMode.value = mode;
    const stop = vi.spyOn(aether.casparPlayoutService, 'stop').mockResolvedValue(undefined);
    const play = vi.spyOn(aether.casparPlayoutService, 'play').mockResolvedValue(undefined);
    playTwo();
    await pass(100);
    expect(stop).toHaveBeenCalledTimes(mode === 'stock' ? 1 : 0);
    expect(play).toHaveBeenCalledTimes(1);
    aether.engineMode.value = 'fork';
});

describe('STOP after the end of the rundown', () => {
    /** What the screen shows: the STOP of a row, or the one for what is on air without a row. */
    const stop = async () => {
        const { isOnAirWithoutRow, isPlayoutPlaying } = await import('../playout');
        expect(isOnAirWithoutRow.value && isPlayoutPlaying.value).toBe(false);
        return isPlayoutPlaying.value ? 'row' : isOnAirWithoutRow.value ? 'no row' : 'none';
    };
    const pressStop = async () => {
        void playing.stopFromScreen();
        await pass(1000);
        expect([engine.picture, engine.live]).toEqual(['', '']);
        expect(store.onAirPlaylistId).toBeNull();
        expect(await stop()).toBe('none');
    };
    beforeEach(async () => {
        engine.clipMs = (id) => (id === 'fallback' ? 600_000 : 5000);
        await start([row('a', '16'), row('b', '12')], [row('f', '18')], 1);
        expect(await stop()).toBe('row');
    });
    it('takes the fallback off', async () => {
        await pass(8000);
        expect(engine.picture).toBe('fallback');
        expect(await stop()).toBe('no row');
        await pressStop();
    });
    it('takes the source of the Live button off, also when no fallback is there', async () => {
        engine.hasFallback = false;
        (await import('../../stores/settings')).useSettingsStore().updateSettings({ liveInputSourceName: 'STUDIO' });
        void aether.casparPlayoutService.cutToLive!();
        await pass(12_000);
        expect(engine.live).toBe('STUDIO');
        expect(await stop()).not.toBe('none');
        await pressStop();
    });
    it('is not there without a connection, and not after a STOP', async () => {
        await pass(8000);
        aether.isCasparConnected.value = false;
        expect(await stop()).toBe('none');
        aether.isCasparConnected.value = true;
        await pressStop();
    });
    it('a press that lands on PLAY just as the rundown ends does nothing, and one after that plays', async () => {
        store.activePlaylistId = store.playlists[0].id;
        while ((await stop()) === 'row') await pass(5);
        for (const wait of [0, 100, 300, 200]) {
            await pass(wait);
            void playing.playFromBar();
            await pass(0);
            expect(engine.log.at(-1)).not.toBe('PLAY 1-10');
        }
        await pass(200);
        expect(engine.picture).toBe('fallback');
        void playing.playFromBar();
        await pass(500);
        expect(engine.picture).toBe('b');
    });
    it('PLAY right after a STOP plays', async () => {
        store.activePlaylistId = store.playlists[0].id;
        void playing.stopFromScreen();
        await pass(50);
        void playing.playFromBar();
        await pass(1500);
        expect(now()).toMatchObject({ clip: 'b', playlist: 'one', row: 'b', playing: true });
    });
    it('PLAY from the fallback is a cut, without a STOP first', async () => {
        await pass(8000);
        engine.log = [];
        store.activePlaylistId = store.playlists[0].id;
        void playing.playRow(0);
        expect(await black(2000)).toBe(0);
        expect(engine.log).not.toContain('CLEAR 1-10');
        expect(await stop()).toBe('row');
    });
});

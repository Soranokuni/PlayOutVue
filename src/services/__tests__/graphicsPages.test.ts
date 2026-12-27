// @vitest-environment happy-dom
import { underLiveRule } from '../../lib/graphicsLayers';
import { watch } from 'vue';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The station logo on its own layer (30) and the badge on layer 32, end to end
 * against an engine that keeps what is on its layers and runs the `ONAIR` lines
 * of a row at the cut, without asking Aether. After every command the test looks
 * at the screen: two logos, or a row without one, are the worst mistakes here.
 */
type Files = 'new' | 'old' | 'none';
interface Page { template: string; data: any; old: boolean }
interface Screen { logos: number; tag: string; rating: string }

const engine = {
    mode: 'fork' as 'fork' | 'stock',
    files: 'new' as Files,
    layers: new Map<number, Page>(),
    foreground: '',
    /** Something plays on layer 20. */
    live: false,
    waiting: [] as string[],
    lines: new Map<string, any[]>(),
    log: [] as string[],
    screens: [] as Screen[],
    /** Commands that fail once, by the text of the log. */
    fail: [] as RegExp[],
    /** Runs once, right before the first command whose log line matches. */
    /** Updates for a page that was not there. */
    missed: [] as string[],
    /** The connection is gone: every command fails. */
    down: false,
    /** The engine hangs: a command waits for this, which rejects when its process is ended. */
    hung: null as null | Promise<never>,
    /** The first command that hangs. None: all of them do. */
    hungFrom: null as null | string,
    /** Nothing listens on the port: a command tries for 2 s, and an engine that comes meanwhile gets it. */
    closed: false,
    /** The template folder answers only then. */
    hang: null as null | Promise<void>,
    /** The disk with the SVGs answers only then. */
    disk: null as null | Promise<void>,
    /** The folder of the pages does not answer for a picture. */
    picture: null as null | Promise<void>,
    /** This command runs at once and is answered only then. */
    late: null as null | { at: RegExp; until: Promise<void> },
    /** `PLAY` is answered, but the clip has no frame yet. */
    slow: false,
    hook: null as null | { at: RegExp; run: () => void },
    /** The logo picture cannot be put in the template folder. */
    noPicture: false,
    /** The files of the drawings cannot be read. */
    noSvg: false,
    /** How long the read of a drawing takes, by its path. */
    slowRead: {} as Record<string, number>,
    failRead: '',
    /** The drive of this file does not answer. */
    hangFile: '',
    /** How long each call takes. */
    delay: 0,
    slowCall: {} as Record<string, number>,
    /** The worker in Rust: one command at a time, each this long. */
    worker: 0,
    line: Promise.resolve() as Promise<unknown>,
    /** The connection is lost at this command, once, before the engine has it. */
    lost: null as null | RegExp,
    /** Commands that the engine refuses for as long as this is set. */
    refuse: null as null | RegExp,
    /** The answer to the next command like this stops in the middle. */
    half: null as null | RegExp,
    bootInfo: null as any,
    checkpoint: null as any,
    /** What Rust was asked about the graphics of the bar. */
    bar: [] as unknown[],
    /** How often Rust was told that the engine answered a heartbeat. */
    seen: 0,
};
let aether: typeof import('../caspar');

const screen = (): Screen => {
    const out = { logos: 0, tag: '', rating: '' };
    const show = (data: any) => {
        out.logos += 1;
        if (data.show_tag && data.show_tag !== 'none') out.tag += data.show_tag;
    };
    const logo = engine.layers.get(30);
    if (logo && logo.data?.show_station_logo !== false) show(logo.data);
    const badge = engine.layers.get(32);
    if (badge) {
        if (badge.old || badge.data.logo_layer !== 30) show(badge.data);
        if (badge.data.rating !== 'none') out.rating = badge.data.rating;
    }
    return out;
};
const look = () => { engine.screens.push(screen()); };

const describeData = (layer: number, data: any) => (data.logo_only ? 'logo only' : layer === 30
    ? data.show_tag
    : layer === 32
        ? `${data.rating}${data.logo_layer === 30 ? '' : ` with logo ${data.show_tag}`}${data.row ? ` row ${data.row}` : ''}`
        : JSON.stringify(data));
const meet = (text: string) => {
    if (!engine.hook?.at.test(text)) return;
    const { run: act } = engine.hook;
    engine.hook = null;
    act();
};
/** One graphics command; returns whether it worked. */
function run(verb: 'ADD' | 'UPDATE' | 'CLEAR', layer: number, data?: any, template = ''): boolean {
    const text = verb === 'CLEAR' ? `CLEAR ${layer}` : `${verb} ${layer} ${describeData(layer, data)}`;
    meet(text);
    engine.log.push(text);
    const failing = engine.fail.findIndex((at) => at.test(text));
    if (failing >= 0) {
        engine.fail.splice(failing, 1);
        return false;
    }
    if (verb === 'CLEAR') engine.layers.delete(layer);
    else if (verb === 'ADD') {
        const missing = template.startsWith('playout/logo') ? engine.files !== 'new' : engine.files === 'none';
        if (missing) return false;
        engine.layers.set(layer, { template, data, old: engine.files === 'old' || !['playout/advisory', 'playout/logo'].includes(template) });
    } else {
        const page = engine.layers.get(layer);
        if (!page) {
            engine.missed.push(text);
            return false;
        }
        // A page of today reads nothing but the logo of such an update.
        page.data = data.logo_only && !page.old
            ? { ...page.data, customLogoSvg: undefined, customLogoImage: undefined, ...Object.fromEntries(Object.entries(data).filter(([key]) => /^customLogo(Svg|Image|Keep)$/.test(key))) }
            : data.customLogoKeep && !data.customLogoSvg && engine.files === 'new'
                ? { ...data, customLogoSvg: page.data.customLogoSvg, customLogoImage: page.data.customLogoImage }
                : data;
        page.data = JSON.parse(JSON.stringify(page.data));
    }
    return true;
}

let seq = 0;
const event = (kind: string, tag: string, reason = 'auto') =>
    aether.__forkTestHooks.handleEngineEvent({ seq: ++seq, kind, tag, frame: seq * 10, timeMs: 0, reason });
/** The row on layer 10. A take may have a tag of its own. */
const rowOnAir = () => engine.foreground.split(':')[0];

/** The lines of a row, all on its first frame. */
function firstFrame(tag: string): string[] {
    const failed: string[] = [];
    for (const action of engine.lines.get(tag) ?? []) {
        if (action.kind === 'command') {
            const cleared = /^CLEAR 1-(\d+)$/.exec(action.cmd);
            if (cleared) run('CLEAR', Number(cleared[1]));
        } else {
            const verb = action.kind === 'cgAdd' ? 'ADD' : 'UPDATE';
            if (!run(verb, action.layer, action.data, action.template)) failed.push(`CG ${verb} 404`);
        }
    }
    engine.lines.delete(tag);
    look();
    return failed;
}
/** The engine makes the cut by itself; Aether hears of it when `tell` runs. */
function cut(): { tell: () => void } {
    const before = engine.foreground;
    engine.foreground = engine.waiting.shift() ?? '';
    const now = engine.foreground;
    engine.log.push(`-- ${now}`);
    const failed = firstFrame(now);
    return {
        tell() {
            event('ended', before, 'ended');
            if (now) event('onair', now);
            for (const reason of failed) event('actionfailed', now, reason);
        },
    };
}

/** `INFO 1-<any layer>` as CasparCG 2.5 answers it: always the whole channel. */
function wholeChannel(): string {
    const layer = (n: number, producer: string, path: string) =>
        `<layer_${n}><background><producer>empty</producer></background><foreground><file><path>${path}</path></file><paused>false</paused><producer>${producer}</producer></foreground></layer_${n}>`;
    const video = engine.foreground ? layer(10, 'ffmpeg', `D:/media/${engine.foreground}.mp4`) : '<layer_10><event><seq>20</seq></event></layer_10>';
    const others = [...engine.layers].sort(([a], [b]) => a - b)
        .map(([n, page]) => layer(n, page.template === 'picture' ? 'image' : 'html', `file://C:/CasparCG/template/${page.template}.html`));
    return `201 INFO OK\r\n<?xml version="1.0" encoding="utf-8"?>\n<channel><stage><frame>1</frame><layer>${video}${others.join('')}</layer></stage></channel>\r\n`;
}

function fakeInvoke(cmd: string, args: any = {}): unknown {
    switch (cmd) {
        case 'caspar_engine_detect':
            return { mode: engine.mode, info: null, restarted: false, replayed: [], replayLost: false };
        case 'caspar_graphics_templates':
            return { split: engine.files === 'new', reason: `${engine.files} files` };
        case 'recovery_boot_info':
            return engine.bootInfo;
        case 'recovery_checkpoint_update':
            engine.checkpoint = JSON.parse(JSON.stringify(args.context));
            return null;
        case 'caspar_fork_probe':
            return {
                channel: 1, layer: 10, instance: 1, frame: 0, eventSeq: 0,
                foreground: engine.foreground ? { tag: engine.foreground, producer: 'ffmpeg', frame: 50, frames: 500, paused: false, starting: false } : null,
                waiting: engine.waiting.map((tag) => ({ tag, producer: 'ffmpeg', auto: true })),
                fallback: { set: false, tag: '', active: false, stall: 0 },
            };
        case 'caspar_fork_queue_clear': {
            meet('QUEUE CLEAR');
            engine.log.push(`QUEUE CLEAR${args.after ? ` AFTER ${args.after}` : ''}`);
            if (args.expect && args.expect !== engine.foreground) return { code: 409, body: '409' };
            const kept = args.after ? engine.waiting.slice(0, engine.waiting.indexOf(args.after) + 1) : [];
            for (const tag of engine.waiting) if (!kept.includes(tag)) engine.lines.delete(tag);
            engine.waiting = kept;
            return { code: 201, body: '201 QUEUE CLEAR OK' };
        }
        case 'caspar_fork_item': {
            const { verb, item } = args;
            meet(`${verb.toUpperCase()} ${item.tag}`);
            engine.log.push(`${verb.toUpperCase()} ${item.tag}`);
            if (engine.refuse?.test(engine.log.at(-1)!)) return { code: 404, body: '404' };
            if (item.expect && item.expect !== engine.foreground) return { code: 409, body: '409' };
            if (verb === 'loadbg') engine.waiting = [item.tag, ...engine.waiting.slice(1)];
            else engine.waiting.push(item.tag);
            return { code: 202, body: '202 OK' };
        }
        case 'caspar_fork_onair':
            meet(`ONAIR ${args.tag}`);
            // A live source is on air at once here.
            if (args.layer === 20) {
                engine.lines.set(args.tag, JSON.parse(JSON.stringify(args.actions)));
                firstFrame(args.tag);
                return args.actions.map(() => ({ code: 202, body: '202 ONAIR RAN' }));
            }
            engine.lines.set(args.tag, JSON.parse(JSON.stringify([...(engine.lines.get(args.tag) ?? []), ...args.actions])));
            return args.actions.map(() => ({ code: 202, body: '202 ONAIR OK' }));
        case 'caspar_clear_layer':
        {
            const cleared = run('CLEAR', args.layer);
            look();
            if (!cleared) throw new Error('Error (code 500)');
            return null;
        }
        case 'caspar_cg_add':
        case 'caspar_cg_update': {
            const data = JSON.parse(JSON.stringify(args.data));
            const ok = run(cmd === 'caspar_cg_add' ? 'ADD' : 'UPDATE', args.layer, data, args.template);
            look();
            if (!ok) throw new Error('Error (code 404)');
            return null;
        }
        case 'caspar_cg_stop':
            engine.log.push(`STOP ${args.layer}`);
            return null;
        case 'caspar_send_command': {
            const info = /^INFO 1-(\d+)$/.exec(args.cmd);
            if (engine.refuse?.test(args.cmd)) {
                meet(`${args.cmd} again`);
                // The answer stops in the middle.
                if (info?.[1] === '30') return wholeChannel().split('<layer_30>')[0];
                throw new Error('Error (code 500)');
            }
            if (engine.half?.test(args.cmd)) {
                engine.half = null;
                // As `amcp.rs` says it.
                throw `The answer of CasparCG to '${args.cmd}' stopped in the middle.`;
            }
            if (engine.lost?.test(args.cmd)) {
                engine.lost = null;
                throw new Error('AMCP command timed out');
            }
            if (info) {
                meet(args.cmd);
                return wholeChannel();
            }
            if (args.cmd.startsWith('INFO')) return '201 INFO OK';
            meet(args.cmd);
            engine.log.push(args.cmd.startsWith('PLAY 1-10 ') ? 'PLAY 1-10 clip' : args.cmd.replace(/ TAG live:.*/, ' TAG live'));
            if (args.cmd === 'PLAY 1-10') {
                engine.foreground = engine.waiting.shift() ?? '';
                if (!engine.slow) firstFrame(engine.foreground);
            }
            const clip = /^PLAY 1-10 "(.+?)\.mp4"/.exec(args.cmd);
            if (clip) engine.foreground = clip[1]!;
            if (args.cmd === 'CLEAR 1-10') {
                // The whole layer, with what is loaded behind it.
                engine.foreground = '';
                engine.waiting = [];
                engine.lines.clear();
            }
            if (args.cmd === 'CLEAR 1-20') engine.live = false;
            if (args.cmd.startsWith('PLAY 1-20')) engine.live = true;
            return '202 OK';
        }
        case 'graphics_reconcile':
        case 'graphics_all_down':
            engine.bar.push([cmd, args]);
            // Without an answer: nothing else may wait for it.
            return new Promise(() => {});
        case 'graphics_seen':
            engine.seen += 1;
            throw new Error('nobody waits for it');
        case 'graphics_logo_image':
            engine.log.push(`PICTURE ${args.image}`);
            if (engine.noPicture) throw { code: 'deploy_failed', detail: 'no' };
            return null;
        case 'read_svg_file':
            engine.log.push(`READ ${args.path}`);
            if (engine.noSvg) throw new Error('no');
            return `<svg>${args.path}</svg>`;
        case 'verify_playback_ready':
            return { ready: true, fileExists: true, hasDbEntry: true, hasSidecar: true, qcPassed: true, mezzanineOk: true, warnings: [], durationMs: 10_000, fpsNum: 25, fpsDen: 1, error: '' };
        case 'compute_frame_trim':
            return { in_frame: 0, out_frame: 250, duration_frames: 250, fps_rational: '25/1' };
        case 'prepare_caspar_media_path':
            return String(args.path).replace('D:/media/', '');
        default:
            return null;
    }
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string, args?: any) => {
    if (engine.down && cmd.startsWith('caspar_')) throw new Error('connection lost');
    if (cmd.startsWith('caspar_') && engine.hungFrom && cmd === engine.hungFrom) engine.hungFrom = null;
    if (cmd.startsWith('caspar_') && engine.hung && !engine.hungFrom) await engine.hung;
    if (cmd.startsWith('caspar_') && engine.closed) {
        await new Promise((done) => setTimeout(done, 2000));
        if (engine.closed) throw new Error('CasparCG is unreachable');
    }
    if (cmd === 'caspar_graphics_templates' && engine.hang) await engine.hang;
    if (cmd === 'read_svg_file') await engine.disk;
    if (cmd === 'prepare_caspar_media_path' && engine.hangFile === args.path) await new Promise(() => {});
    if (engine.worker && /^caspar_(send|cg|clear_layer|fork)_?/.test(cmd)) {
        engine.line = engine.line.then(() => new Promise((done) => setTimeout(done, engine.worker)));
        await engine.line;
    }
    if (engine.delay) await new Promise((done) => setTimeout(done, engine.delay));
    const slow = engine.slowCall[`${cmd} ${args?.path ?? ''}`.trim()];
    if (slow) await new Promise((done) => setTimeout(done, slow));
    if (cmd === 'graphics_logo_image') await engine.picture;
    const answer = fakeInvoke(cmd, args);
    if (cmd === 'read_svg_file' && engine.slowRead[args.path]) await new Promise((done) => setTimeout(done, engine.slowRead[args.path]));
    if (cmd === 'read_svg_file' && engine.failRead === args.path) throw new Error('not there');
    if (engine.late && /^caspar_(cg_|clear_layer|send)/.test(cmd) && engine.late.at.test(engine.log.at(-1)!)) {
        const { until } = engine.late;
        engine.late = null;
        await until;
    }
    return answer;
}) }));
const listeners = new Map<string, (event: any) => void>();
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async (name: string, run: any) => { listeners.set(name, run); return () => {}; }),
    emit: vi.fn().mockResolvedValue(undefined),
}));

import { setActivePinia, createPinia } from 'pinia';

const row = (id: string, rating = 'none', tag = 'none', extra: Record<string, unknown> = {}) => ({
    id, playoutvueId: `asset-${id}`, type: 'video', filename: `${id}.mp4`, path: `D:/media/${id}.mp4`,
    duration_ms: 10_000, trim_in_ms: 0, trim_out_ms: 10_000, ingestorStatus: 'ready',
    complianceRating: rating, content_type: tag, ...extra,
}) as any;
/** STOP with the logo on its own layer. The badge goes first; the page comes back when no row can draw on it any more. */
const STOP_SPLIT = ['CLEAR 32', 'UPDATE 30 none', 'CLEAR 33', 'CLEAR 1-10', 'CLEAR 1-20', 'CLEAR 31', 'CLEAR 34', 'UPDATE 30 none', 'CLEAR 32', 'ADD 32 none'];
const show = () => [row('a', '16', 'movie'), row('b', '12', 'news'), row('c', 'none', 'kids'), row('d', '18')];

const pass = (ms = 200) => vi.advanceTimersByTimeAsync(ms);
let settings: any;
let store: any;
/** A new Aether, on the engine as it is. */
async function start({ connect = true } = {}) {
    vi.resetModules();
    listeners.clear();
    aether = await import('../caspar');
    const { useRundownStore } = await import('../../stores/rundown');
    const { useSettingsStore } = await import('../../stores/settings');
    settings = useSettingsStore();
    store = useRundownStore();
    vi.spyOn(store, 'startPlaybackProgressTimer').mockImplementation(() => {});
    store.playlists[0]!.items = show();
    if (!connect) return;
    const connected = aether.casparPlayoutService.connect();
    await pass(500);
    await connected;
    await pass(3000);
}
async function take(id: string, items = show()) {
    store.playlists[0].items = items;
    const playing = aether.casparPlayoutService.play(items, items.findIndex((it) => it.id === id));
    await pass(engine.mode === 'stock' ? 2500 : 50);
    await playing;
    if (engine.mode === 'fork' && engine.foreground) event('onair', engine.foreground, 'take');
    await pass(engine.mode === 'stock' ? 2500 : 50);
}
/** As the STOP button. */
const stop = async () => { await aether.casparPlayoutService.stop({ lowerGraphics: true }); };
/** What went to the engine since the last look at it, graphics and playout alike. */
const sent = () => engine.log.splice(0);
/** With each connection: an Aether before this one may have left it off. */
/** What is under a source of before gets its sound and its badge back, on each connection. */
const isClipBack = (line: string) => /^MIXER 1-(10 VOLUME|32 OPACITY) 1$|^CG 1-3[02] INVOKE/.test(line);
const clean = () => { sent(); engine.screens = []; };
const logos = () => [...new Set(engine.screens.map((s) => s.logos))].sort();
const on = (...layers: number[]) => layers.map((layer) => engine.layers.get(layer)?.template ?? null);

beforeEach(async () => {
    vi.useFakeTimers();
    localStorage.clear();
    setActivePinia(createPinia());
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(engine, { refuse: null, half: null, noPicture: false, noSvg: false, slowRead: {}, failRead: '', hangFile: '', delay: 0, slowCall: {}, worker: 0, line: Promise.resolve(), live: false, lost: null,
        mode: 'fork', files: 'new', layers: new Map(), foreground: '', waiting: [], lines: new Map(), log: [], screens: [], fail: [], slow: false, missed: [], down: false, hung: null, hungFrom: null, closed: false, hang: null, disk: null, picture: null, late: null, hook: null, bootInfo: null, checkpoint: null, bar: [], seen: 0,
    });
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('the logo on its own layer', () => {
    beforeEach(async () => {
        await start();
        clean();
    });

    it('first take: both pages come up on the first frame of the clip', async () => {
        await take('a');
        expect(sent()).toEqual([
            'QUEUE CLEAR', 'LOADBG a', 'PLAY 1-10',
            'CLEAR 31', 'CLEAR 34', 'CLEAR 30', 'ADD 30 movie', 'CLEAR 32', 'ADD 32 16 row a',
            'QUEUE b', 'QUEUE c',
        ]);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(logos()).toEqual([1]);
    });

    it('next cut: the engine updates both pages itself, and Aether adds nothing', async () => {
        await take('a');
        clean();
        const { tell } = cut();
        expect(sent()).toEqual(['-- b', 'CLEAR 31', 'CLEAR 34', 'UPDATE 30 news', 'UPDATE 32 12 row b']);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        // Long after the take: nothing of ours can have come after the cut.
        await pass(5000);
        tell();
        await pass();
        expect(sent()).toEqual(['QUEUE d']);
        // A row without a rating, and one without a tag.
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '18' });
        expect(logos()).toEqual([1]);
    });

    it('STOP: badge and texts go at once, the logo stays without its tag', async () => {
        await take('a');
        clean();
        await stop();
        await pass(2000);
        expect(sent()).toEqual(['QUEUE CLEAR', ...STOP_SPLIT]);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(engine.checkpoint.graphics).toMatchObject({ logoOnAir: true, advisoryOnAir: true });
        expect(logos()).toEqual([1]);
    });

    it('STOP with the station ID switched off: everything goes', async () => {
        settings.updateSettings({ cg: { ...settings.cg, stationIdEnabled: false } });
        await take('a');
        clean();
        await stop();
        await pass(2000);
        expect(sent()).toEqual(['QUEUE CLEAR', 'CLEAR 32', 'CLEAR 33', 'CLEAR 1-10', 'CLEAR 1-20', 'CLEAR 31', 'CLEAR 32', 'CLEAR 34', 'CLEAR 30']);
        expect(on(30, 32)).toEqual([null, null]);
        expect(engine.checkpoint.graphics).toMatchObject({ logoOnAir: false, advisoryOnAir: false });
    });

    it('take after STOP: both pages are there, so tag and badge start on the same frame', async () => {
        await take('a');
        await stop();
        await pass(3000);
        clean();
        await take('b');
        expect(sent()).toEqual([
            'QUEUE CLEAR', 'LOADBG b', 'PLAY 1-10', 'CLEAR 31', 'CLEAR 34', 'UPDATE 30 news', 'UPDATE 32 12 row b', 'QUEUE c', 'QUEUE d',
        ]);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(logos()).toEqual([1]);
    });

    it('STOP in the middle of a take, before the engine reported it', async () => {
        const items = show();
        const playing = aether.casparPlayoutService.play(items, 0);
        await pass(50);
        await playing;
        expect(screen().rating).toBe('16');
        await stop();
        event('onair', 'a', 'take');
        await pass(2000);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        await take('b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(logos()).toEqual([0, 1]);
    });

    it.each([/^CLEAR 32/, /^CLEAR 33/, /^CLEAR 1-10/])('a cut during STOP leaves neither its badge nor its tag (before %s)', async (at) => {
        await take('a');
        // Its lines were on their way to the first frame when the queue was cleared.
        const lines = engine.lines.get('b')!;
        let ran = false;
        engine.hook = { at, run: () => { ran = true; engine.lines.set('b', lines); firstFrame('b'); } };
        await stop();
        await pass(2000);
        expect(ran).toBe(true);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
    });

    // The commands of a STOP, one after the other: the take begins behind each of them.
    it.each(['QUEUE CLEAR', 'CLEAR 32', 'CLEAR 33', 'CLEAR 1-20', 'CLEAR 31', 'CLEAR 34', 'UPDATE 30 none', 'ADD 32 none'])('a take in the middle of a STOP, at %s: one page, the right badge', async (at) => {
        await take('a');
        clean();
        let playing: Promise<unknown> = Promise.resolve();
        engine.hook = {
            at: new RegExp(`^${at}$`),
            run: () => { playing = aether.casparPlayoutService.play(show(), 1); },
        };
        await stop();
        await pass(100);
        await playing;
        event('onair', engine.foreground, 'take');
        await pass(3000);
        expect(engine.hook).toBeNull();
        expect(rowOnAir()).toBe('b');
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(engine.missed).toEqual([]);
        expect(engine.waiting).toEqual(['c', 'd']);
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(engine.missed).toEqual([]);
        expect(logos()).toEqual([1]);
    });

    it('a take while the empty page is not answered yet loads its own', async () => {
        await take('a');
        clean();
        let answer = () => {};
        engine.late = { at: /^ADD 32 none/, until: new Promise<void>((resolve) => { answer = resolve; }) };
        const stopping = stop();
        await pass(50);
        await take('b');
        expect(sent()).toContain('ADD 32 12 row b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        answer();
        await stopping;
        await pass(3000);
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(engine.missed).toEqual([]);
    });

    /** A STOP that waits for the answer to one of its commands, and a take of `b` that overtakes it there. */
    const overtake = async (at: RegExp) => {
        await take('a');
        await pass(5000);
        let answer = () => {};
        engine.late = { at, until: new Promise<void>((resolve) => { answer = resolve; }) };
        const stopping = stop();
        await pass(50);
        const playing = aether.casparPlayoutService.play(show(), 1);
        // A take waits a second for the clears of the STOP, not longer.
        await pass(1050);
        await playing;
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        clean();
        return async () => { answer(); await stopping; await pass(); };
    };
    const bIsOnAir = async () => {
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(aether.__forkTestHooks.state().currentKey).toBe('b');
        expect(engine.waiting).toEqual(['c', 'd']);
        cut().tell();
        await pass();
        expect(aether.__forkTestHooks.state().currentKey).toBe('c');
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(engine.missed).toEqual([]);
    };

    it.each([/^CLEAR 1-20/, /^CLEAR 34/])('a take that overtakes a STOP draws the graphics alone (at %s)', async (at) => {
        const goOn = await overtake(at);
        await goOn();
        expect(sent().filter((line) => / 3[02]/.test(line))).toEqual([]);
        event('onair', engine.foreground, 'take');
        await pass();
        await bIsOnAir();
    });

    it('also when the engine has reported it before the STOP goes on', async () => {
        const goOn = await overtake(/^CLEAR 1-20/);
        event('onair', engine.foreground, 'take');
        await pass();
        await goOn();
        await bIsOnAir();
    });

    it('a template folder that hangs near a cut does not empty the queue', async () => {
        await take('a');
        // The page is gone and the row that waits has an older design: it is replaced.
        engine.fail = [/^ADD 32/, /^UPDATE 32/];
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        let answer = () => {};
        engine.hang = new Promise<void>((resolve) => { answer = resolve; });
        clean();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#333333' });
        aether.forkGraphicsChanged();
        await pass(1000);
        expect(engine.waiting).toEqual(['b', 'c']);
        expect(sent()).toEqual([]);
        answer();
        await pass();
        expect(sent()).toEqual(['QUEUE CLEAR', 'QUEUE b', 'QUEUE c']);
    });

    it('nor does it hold up the row that takes the place of a deleted one', async () => {
        await take('a');
        engine.fail = [/^ADD 32/, /^UPDATE 32/];
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        engine.files = 'old';
        let answer = () => {};
        engine.hang = new Promise<void>((resolve) => { answer = resolve; });
        clean();
        const left = show().filter((it) => it.id !== 'b');
        store.playlists[0].items = left;
        await aether.casparPlayoutService.refreshQueue!(left);
        await pass(100);
        expect(engine.waiting).toEqual(['c', 'd']);
        // The answer is another mode: the rows get its lines.
        answer();
        await pass();
        for (const tag of ['c', 'd']) expect(engine.lines.get(tag)!.some((action) => action.layer === 30)).toBe(false);
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(engine.missed).toEqual([]);
    });

    it('the button shows the advisory again: no row, and both pages', async () => {
        await take('a');
        clean();
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 34', 'UPDATE 30 movie', 'UPDATE 32 16']);
    });

    it('the clear of the inspector takes the badge and leaves the logo with its tag', async () => {
        await take('a');
        clean();
        await aether.casparPlayoutService.clearCompliance!();
        await pass();
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 32', 'CLEAR 34', 'CLEAR 31', 'CLEAR 34', 'UPDATE 30 movie', 'CLEAR 32', 'ADD 32 none']);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '' });
        // The next row finds both pages.
        cut().tell();
        await pass();
        expect(engine.missed).toEqual([]);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it.each([
        [30, 'UPDATE 30 movie', ['UPDATE 30 movie', 'UPDATE 32 16', 'CLEAR 30', 'ADD 30 movie']],
        [32, 'UPDATE 32 16', ['UPDATE 30 movie', 'UPDATE 32 16', 'CLEAR 32', 'ADD 32 16']],
    ])('an update that fails on layer %i loads only that page again', async (_layer, what, expected) => {
        await take('a');
        clean();
        engine.fail = [new RegExp(`^${what}$`)];
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 34', ...expected]);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
    });

    it.each([
        [30, ['CLEAR 31', 'CLEAR 34', 'CLEAR 30', 'UPDATE 32 12 row b', 'ADD 30 news']],
        [32, ['CLEAR 31', 'CLEAR 34', 'UPDATE 30 news', 'CLEAR 32', 'ADD 32 12 row b']],
    ])('a line of a row that fails on layer %i loads only that page again, and the texts of the row go on', async (layer, expected) => {
        await take('a');
        await pass(5000);
        engine.layers.delete(layer);
        const { tell } = cut();
        clean();
        tell();
        await pass();
        expect(sent().filter((line) => !line.startsWith('QUEUE'))).toEqual(expected);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        clean();
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(logos()).toEqual([1]);
    });

    it('a row drawn again after the cut says which row it is, so that its texts go on', async () => {
        await take('a');
        await pass(5000);
        const { tell } = cut();
        // The button is pressed for `a` while the engine has cut to `b` already.
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        clean();
        tell();
        await pass();
        expect(sent().filter((line) => !line.startsWith('QUEUE'))).toEqual(['UPDATE 30 news', 'UPDATE 32 12 row b']);
    });

    it('a second take of the same row is another row for the texts', async () => {
        await take('a');
        clean();
        await take('a');
        expect(sent().find((line) => line.startsWith('UPDATE 32'))).toMatch(/^UPDATE 32 16 row a:t\d+$/);
    });

    it('the fillers get the logo alone', async () => {
        await take('a');
        clean();
        event('onair', 'fallback:1', 'ended');
        await pass();
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 34', 'UPDATE 30 none', 'UPDATE 32 none']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        await stop();
        clean();
        event('onair', 'fallback:2', 'ended');
        await pass();
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 34', 'UPDATE 30 none', 'UPDATE 32 none']);
    });

    it('a live row brings its tag and its badge', async () => {
        const items = [row('a', '16', 'movie'), row('live', '12', 'none', { type: 'live', path: 'DECKLINK 1' }), row('c', '8')];
        await take('a', items);
        event('ended', 'a', 'ended');
        await pass(3000);
        expect(engine.log).toContain('PLAY 1-20 DECKLINK 1 TAG live');
        expect(screen()).toEqual({ logos: 1, tag: 'live', rating: '12' });
        clean();
        await take('c', items);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '8' });
        expect(logos()).toEqual([1]);
    });

    it('a new design is sent to both pages, and the rows that wait are queued again with it', async () => {
        await take('a');
        clean();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#222222' });
        listeners.get('caspar://template-deployed')!({ payload: { accentColor: '#222222' } });
        await pass(500);
        const log = sent();
        expect(log.slice(0, 4)).toEqual(['CLEAR 31', 'CLEAR 34', 'UPDATE 30 movie', 'UPDATE 32 16']);
        expect(log.slice(4)).toEqual(['QUEUE CLEAR', 'QUEUE b', 'QUEUE c']);
        for (const layer of [30, 32]) expect(engine.layers.get(layer)!.data.styling.accentColor).toBe('#222222');
        expect(logos()).toEqual([1]);
    });

    it('a logo picture goes to the logo page alone, and to the rows that wait', async () => {
        await take('a');
        clean();
        const image = `assets/${'a'.repeat(64)}.png`;
        const choose = async (customLogoImage: string) => {
            listeners.get('caspar://template-deployed')!({ payload: { customLogoSvgPath: '', customLogoImage } });
            await pass(500);
        };
        await choose(image);
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 34', `PICTURE ${image}`, 'UPDATE 30 movie', 'UPDATE 32 16', 'QUEUE CLEAR', 'QUEUE b', 'QUEUE c']);
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(image);
        expect(engine.layers.get(32)!.data).not.toHaveProperty('customLogoImage');
        cut().tell();
        await pass();
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(image);

        // One that did not reach the template folder is named all the same: the page keeps the
        // logo it has until the picture loads. Only one that was removed is not named.
        engine.noPicture = true;
        const other = `assets/${'b'.repeat(64)}.png`;
        await choose(other);
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(other);
        engine.noPicture = false;
        clean();
        await pass(10_000);
        cut().tell();
        await pass(500);
        expect(sent()).toContain(`PICTURE ${other}`);
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(other);
        await choose('');
        expect(engine.layers.get(30)!.data).not.toHaveProperty('customLogoImage');
        expect(logos()).toEqual([1]);
    });

    it('an SVG that cannot be read now never reads as no logo', async () => {
        settings.setStationLogo({ customLogoSvgPath: 'C:/a.svg', customLogoImage: '' });
        engine.noSvg = true;
        await take('a');
        expect(engine.layers.get(30)!.data).toMatchObject({ customLogoKeep: true });
        expect(engine.layers.get(30)!.data).not.toHaveProperty('customLogoSvg');
        engine.noSvg = false;
        await pass(10_000);
        cut().tell();
        await pass(500);
        expect(engine.layers.get(30)!.data.customLogoSvg).toBe('<svg>C:/a.svg</svg>');
        expect(engine.layers.get(30)!.data).not.toHaveProperty('customLogoKeep');
        // A deploy while the share is down.
        engine.noSvg = true;
        listeners.get('caspar://template-deployed')!({ payload: { accentColor: '#222222' } });
        await pass(500);
        expect(engine.layers.get(30)!.data.customLogoSvg).toBe('<svg>C:/a.svg</svg>');
    });

    /** `graphics_set_logo` has done its part. */
    const chooseLogo = async (customLogoImage: string, customLogoSvgPath = '') => {
        listeners.get('graphics://station-logo')!({ payload: { customLogoSvgPath, customLogoImage } });
        await pass(500);
    };
    const chosen = `assets/${'c'.repeat(64)}.png`;

    it('a logo that was chosen goes to its page alone: the badge and its texts do not hear of it', async () => {
        await take('a');
        const badge = engine.layers.get(32)!.data;
        clean();
        await chooseLogo(chosen);
        expect(sent()).toEqual([`PICTURE ${chosen}`, 'UPDATE 30 logo only', 'QUEUE CLEAR', 'QUEUE b', 'QUEUE c']);
        expect(engine.layers.get(30)!.data).toMatchObject({ customLogoImage: chosen, show_tag: 'movie' });
        expect(engine.layers.get(32)!.data).toBe(badge);
        expect(settings.cgAdvisoryConfig.customLogoImage).toBe(chosen);
        cut().tell();
        await pass();
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(chosen);
        await chooseLogo('', 'C:/a.svg');
        expect(engine.layers.get(30)!.data).toMatchObject({ customLogoSvg: '<svg>C:/a.svg</svg>' });
        expect(engine.layers.get(30)!.data).not.toHaveProperty('customLogoImage');
        expect(logos()).toEqual([1]);
    });

    it('a logo that was chosen while the drawing of the one before was still being read: that one does not come back', async () => {
        await take('a');
        engine.slowRead = { 'C:/old.svg': 1500 };
        listeners.get('caspar://template-deployed')!({ payload: { customLogoSvgPath: 'C:/old.svg', customLogoImage: '' } });
        await pass(500);
        clean();
        await chooseLogo('', 'C:/new.svg');
        expect(engine.layers.get(30)!.data.customLogoSvg).toBe('<svg>C:/new.svg</svg>');
        await pass(700);
        // The draw that waited goes on as soon as it did before, with the logo of now.
        expect(sent()).toEqual(expect.arrayContaining(['UPDATE 30 logo only', 'UPDATE 30 movie', 'UPDATE 32 16']));
        expect(engine.layers.get(30)!.data.customLogoSvg).toBe('<svg>C:/new.svg</svg>');
    });

    it('a drawing that is not read yet does not hold up a draw, and the logo on air stays', async () => {
        await chooseLogo('', 'C:/old.svg');
        await take('a');
        engine.slowRead = { 'C:/K.svg': 1500, 'C:/new.svg': 1900 };
        listeners.get('caspar://template-deployed')!({ payload: { customLogoSvgPath: 'C:/old.svg', customLogoImage: '', customRatingSvgPaths: { K: 'C:/K.svg' } } });
        await pass(500);
        clean();
        await chooseLogo('', 'C:/new.svg');
        await pass(700);
        expect(sent()).toEqual(expect.arrayContaining(['UPDATE 30 movie', 'UPDATE 32 16']));
        expect(engine.layers.get(30)!.data).toMatchObject({ customLogoKeep: true });
        await pass(1000);
        expect(engine.layers.get(30)!.data.customLogoSvg).toBe('<svg>C:/new.svg</svg>');
    });

    it('a logo that was chosen while a draw waits for the engine and a row cuts in: the row is drawn with it', async () => {
        await take('a');
        let answer = () => {};
        engine.late = { at: /^UPDATE 30 movie/, until: new Promise((done) => { answer = done; }) };
        void aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        await pass();
        cut().tell();
        await chooseLogo('', 'C:/new.svg');
        clean();
        answer();
        await pass();
        expect(sent()).toContain('UPDATE 30 news');
        expect(engine.layers.get(30)!.data.customLogoSvg).toBe('<svg>C:/new.svg</svg>');
    });

    it('a take whose first frame comes right after the logo that was chosen: its lines had the one before', async () => {
        await take('a');
        engine.slow = true;
        const items = show();
        const playing = aether.casparPlayoutService.play(items, 1);
        await pass(50);
        await playing;
        await chooseLogo('', 'C:/new.svg');
        firstFrame(engine.foreground);
        expect(engine.layers.get(30)!.data).not.toHaveProperty('customLogoSvg');
        event('onair', engine.foreground, 'take');
        await pass();
        expect(engine.layers.get(30)!.data).toMatchObject({ customLogoSvg: '<svg>C:/new.svg</svg>', show_tag: 'news' });
    });

    it('a logo that was chosen while nothing plays, and one whose page is gone', async () => {
        await stop();
        clean();
        await chooseLogo(chosen);
        expect(sent()).toEqual([`PICTURE ${chosen}`, 'UPDATE 30 logo only']);
        await take('a');
        engine.layers.delete(30);
        clean();
        await chooseLogo('');
        const log = sent();
        // The page of the badge gets the same row again, and lets its texts go on.
        expect(log.slice(0, 6)).toEqual(['UPDATE 30 logo only', 'CLEAR 31', 'CLEAR 34', 'CLEAR 30', 'UPDATE 32 16 row a', 'ADD 30 movie']);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
    });

    it('a logo that was chosen while it is turned off for an idle channel waits for the take', async () => {
        settings.updateSettings({ cg: { stationIdEnabled: false } });
        await take('a');
        await stop();
        clean();
        await chooseLogo(chosen);
        expect(screen().logos).toBe(0);
        await take('a');
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(chosen);
    });

    it('a logo that was chosen with one page for everything: it is told to change nothing else, also after a cut', async () => {
        await stop();
        engine.files = 'old';
        await start();
        engine.layers.clear();
        await start();
        await take('a');
        engine.files = 'new';
        const reloading = aether.casparPlayoutService.reloadComplianceTemplate!();
        await pass(500);
        await reloading;
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        clean();
        await chooseLogo(chosen);
        expect(sent()).toEqual([`PICTURE ${chosen}`, 'UPDATE 32 logo only', 'QUEUE CLEAR', 'QUEUE b', 'QUEUE c']);
        expect(engine.layers.get(32)!.data).toMatchObject({ customLogoImage: chosen, rating: '16' });
        // The engine cuts to b right before the command arrives: b keeps its rating.
        engine.hook = { at: /logo only/, run: () => cut() };
        await chooseLogo('');
        expect(screen()).toMatchObject({ logos: 1, rating: '12' });
    });

    it('a reload brings both pages from the disk again', async () => {
        await take('a');
        clean();
        const reloading = aether.casparPlayoutService.reloadComplianceTemplate!();
        await pass(500);
        await reloading;
        expect(sent().filter((line) => !line.startsWith('QUEUE'))).toEqual([
            'CLEAR 32', 'CLEAR 30', 'CLEAR 31', 'CLEAR 34', 'CLEAR 30', 'CLEAR 32', 'ADD 30 movie', 'ADD 32 16',
        ]);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        clean();
        cut().tell();
        await pass();
        expect(logos()).toEqual([1]);
    });

    it('older files that came back while nothing played: one page again, and never two logos', async () => {
        await take('a');
        engine.files = 'old';
        clean();
        await stop();
        expect(sent().slice(-3)).toEqual(['CLEAR 32', 'ADD 32 none with logo none', 'CLEAR 30']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        clean();
        await take('b');
        expect(sent().slice(0, 6)).toEqual(['QUEUE CLEAR', 'LOADBG b', 'PLAY 1-10', 'CLEAR 31', 'CLEAR 34', 'UPDATE 32 12 with logo news']);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(logos()).toEqual([1]);
    });
});

describe('the rows that wait, when the mode changes under them', () => {
    /** Split, with `a` on air; the page of 32 is lost, and the files are old by now. */
    const lose = async () => {
        await start();
        await take('a');
        engine.fail = [/^ADD 32/, /^UPDATE 32/];
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        engine.files = 'old';
        clean();
    };

    it('they are queued again with the lines of the new mode', async () => {
        await lose();
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        await pass();
        expect(sent()).toEqual(['CLEAR 31', 'CLEAR 34', 'CLEAR 32', 'ADD 32 16 with logo movie', 'CLEAR 30', 'QUEUE CLEAR', 'QUEUE b', 'QUEUE c']);
        for (const tag of ['b', 'c']) {
            const drawn = engine.lines.get(tag)!.filter((action) => action.kind !== 'command');
            expect(drawn.map((action) => action.layer)).toEqual([32]);
            expect(drawn[0].data).not.toHaveProperty('logo_layer');
        }
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it('also in the last seconds before the cut, where a new design alone would leave the next one', async () => {
        await lose();
        await pass(8000);
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        await pass();
        expect(sent()).toContain('QUEUE b');
        expect(engine.lines.get('b')!.some((action) => action.layer === 30)).toBe(false);
    });

    it('a cut that comes before that is put right as soon as Aether hears of it', async () => {
        await lose();
        // At the moment the new page is loaded, the engine cuts to `b` with the old lines.
        let tell = () => {};
        engine.hook = { at: /^ADD 32/, run: () => { ({ tell } = cut()); } };
        await aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        clean();
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(logos()).toEqual([1]);
    });
});

describe('a take whose first frame comes late', () => {
    it('is drawn again when its lines were made for the other mode', async () => {
        engine.files = 'old';
        await start();
        await take('a');
        engine.slow = true;
        const playing = aether.casparPlayoutService.play(show(), 1);
        await pass(50);
        await playing;
        // Meanwhile the page is lost, and the button brings both new ones.
        await aether.casparPlayoutService.clearCompliance!();
        engine.files = 'new';
        await aether.casparPlayoutService.applyComplianceForItem!(show()[1]);
        await pass(3000);
        firstFrame(engine.foreground);
        expect(screen().logos, 'the lines of the old mode').toBe(2);
        event('onair', engine.foreground, 'take');
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it('takes off the page that is too much, when the engine cut before the rows were queued again', async () => {
        await start();
        await take('a');
        const button = () => aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
        // The page of the logo is lost: the rows that wait load it themselves.
        engine.fail = [/^UPDATE 30/, /^ADD 30/];
        await button();
        settings.updateCgAdvisoryFromDeployedPreset({ accentColor: '#444444' });
        aether.forkGraphicsChanged();
        await pass();
        expect(engine.lines.get('b')!.some((action) => action.kind === 'cgAdd' && action.layer === 30)).toBe(true);
        // Then the other one is lost too, and the station has chosen a template of its own.
        engine.fail = [/^ADD 30/, /^UPDATE 32/, /^ADD 32/];
        await button();
        await pass(5000);
        settings.updateSettings({ cgExplanationTemplate: 'station/rating' });
        let tell = () => {};
        engine.hook = { at: /^QUEUE CLEAR/, run: () => { ({ tell } = cut()); } };
        await button();
        await pass(10);
        expect(screen().logos, 'the lines of the old mode').toBe(2);
        tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(on(30)).toEqual([null]);
    });
});

describe('one page for everything', () => {
    it('older files: the lines are those of 3.x, and layer 30 is not touched', async () => {
        engine.files = 'old';
        engine.layers.set(30, { template: 'picture', data: { show_station_logo: false }, old: true });
        await start();
        clean();
        await take('a');
        expect(sent()).toEqual([
            'QUEUE CLEAR', 'LOADBG a', 'PLAY 1-10', 'CLEAR 31', 'CLEAR 34', 'CLEAR 32', 'ADD 32 16 with logo movie', 'QUEUE b', 'QUEUE c',
        ]);
        await pass(5000);
        cut().tell();
        await pass();
        expect(sent()).toEqual(['-- b', 'CLEAR 31', 'CLEAR 34', 'UPDATE 32 12 with logo news', 'QUEUE d']);
        clean();
        await stop();
        await pass(2000);
        // The logo stays, now also with older files.
        expect(sent()).toEqual(['QUEUE CLEAR', 'UPDATE 32 none with logo none', 'CLEAR 33', 'CLEAR 1-10', 'CLEAR 1-20', 'CLEAR 31', 'CLEAR 34', 'UPDATE 32 none with logo none']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(on(30)).toEqual(['picture']);
    });

    it('a template of the station: the same, and STOP clears it as ever', async () => {
        await start();
        settings.updateSettings({ cgExplanationTemplate: 'station/rating' });
        clean();
        await take('a');
        expect(on(30, 32)).toEqual([null, 'station/rating']);
        expect(engine.layers.get(32)!.data).not.toHaveProperty('logo_layer');
        clean();
        await stop();
        await pass(2000);
        expect(sent()).toEqual(['QUEUE CLEAR', 'CLEAR 32', 'CLEAR 33', 'CLEAR 1-10', 'CLEAR 1-20', 'CLEAR 31', 'CLEAR 32', 'CLEAR 34']);
        expect(on(30, 32)).toEqual([null, null]);
    });

    it('a binary without the command counts as older files', async () => {
        const { invoke } = await import('@tauri-apps/api/core');
        await start({ connect: false });
        const real = vi.mocked(invoke).getMockImplementation()!;
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: any) => {
            if (cmd === 'caspar_graphics_templates') throw new Error('Command not found');
            return real(cmd, args);
        });
        await take('a');
        await pass(3000);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        vi.mocked(invoke).mockImplementation(real);
    });
});

describe('after an upgrade', () => {
    /** Aether 3.x left `a` on air: its page draws the logo too. */
    const legacy = () => {
        engine.foreground = 'a';
        engine.layers.set(32, { template: 'playout/advisory', old: true, data: { rating: '16', show_tag: 'movie', show_station_logo: true } });
    };
    const deploy = async () => {
        engine.files = 'new';
        listeners.get('caspar://template-deployed')!({ payload: null });
        const reloading = aether.casparPlayoutService.reloadComplianceTemplate!();
        await pass(1000);
        await reloading;
    };

    it('the page that runs draws the logo until the next STOP, also after a deploy', async () => {
        engine.files = 'old';
        legacy();
        await start();
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });

        engine.screens = [];
        await deploy();
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        expect(engine.layers.get(32)!.data).not.toHaveProperty('logo_layer');
        cut().tell();
        await pass(5000);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(Math.max(...logos())).toBe(1);

        clean();
        await stop();
        expect(screen()).toMatchObject({ tag: '', rating: '' });
        await pass(600);
        // The new page is up under the old one, with the same logo, until it has surely drawn.
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        await pass(2000);
        const log = sent();
        expect(log.filter((line) => !/^CLEAR (33|1-)/.test(line))).toEqual([
            'QUEUE CLEAR', 'UPDATE 32 none with logo none', 'CLEAR 31', 'CLEAR 34', 'UPDATE 32 none with logo none', 'ADD 30 none', 'CLEAR 32',
            'CLEAR 31', 'CLEAR 34', 'UPDATE 30 none', 'CLEAR 32', 'ADD 32 none',
        ]);
        expect(log).toEqual(expect.arrayContaining(['CLEAR 33', 'CLEAR 1-10', 'CLEAR 1-20']));
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        // At no moment without a logo.
        expect(logos()).not.toContain(0);

        clean();
        await take('b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(logos()).toEqual([1]);
    });

    it.each([0, 30, 300, 690, 720])('a take %i ms after that STOP wins', async (after) => {
        legacy();
        engine.foreground = 'a';
        await start();
        clean();
        await stop();
        await pass(after);
        const won = engine.log.length;
        engine.screens = [];
        await take('b');
        await pass(3000);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        // The badge of the row that won stays all the time, and so does a logo.
        const cuts = engine.log.slice(won);
        const drawn = cuts.findIndex((line) => /^(ADD|UPDATE) 32 12/.test(line));
        expect(drawn).toBeGreaterThan(0);
        expect(cuts.slice(drawn)).not.toContain('CLEAR 32');
        expect(logos()).not.toContain(0);
        expect(engine.missed).toEqual([]);
        clean();
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        await stop();
        await pass(3000);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
    });

    it('a take that begins at the last moment of the overlap keeps its badge', async () => {
        legacy();
        await start();
        await stop();
        // The loop has looked for the last time, and the take is there right behind it.
        let playing: Promise<unknown> = Promise.resolve();
        await pass(0);
        for (let i = 0; i < 40 && !engine.log.includes('ADD 30 none'); i += 1) await pass(1);
        setTimeout(() => { playing = aether.casparPlayoutService.play(show(), 1); }, 700);
        await pass(700);
        clean();
        await pass(50);
        await playing;
        event('onair', engine.foreground, 'take');
        await pass(3000);
        expect(on(32)).toEqual(['playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(engine.screens.filter((s) => s.rating === '12').length).toBe(engine.screens.length);
        expect(logos()).toEqual([1]);
    });

    it.each(['of Aether', 'of the session'])('an end %s at any moment of the overlap leaves one logo at the next start', async (what) => {
        for (const after of [0, 50, 300, 650, 699, 700, 750]) {
            vi.clearAllTimers();
            Object.assign(engine, { layers: new Map(), waiting: [], lines: new Map(), down: false });
            legacy();
            await start();
            await stop();
            await pass(after);
            engine.down = true;
            if (what === 'of Aether') vi.clearAllTimers();
            else {
                aether.isCasparConnected.value = false;
                await pass(1000);
            }
            engine.down = false;
            if (what === 'of Aether') await start();
            else {
                const connected = aether.casparPlayoutService.connect();
                await pass(500);
                await connected;
                await pass(3000);
            }
            expect(on(30, 32), `${after} ms`).toEqual(after === 0 && !engine.layers.has(30) ? [null, 'playout/advisory'] : ['playout/logo', 'playout/advisory']);
            expect(screen(), `${after} ms`).toEqual({ logos: 1, tag: '', rating: '' });
            await take('b');
            expect(screen(), `${after} ms`).toEqual({ logos: 1, tag: 'news', rating: '12' });
            cut().tell();
            await pass();
            expect(screen(), `${after} ms`).toEqual({ logos: 1, tag: 'kids', rating: '' });
        }
    });

    it.each([1, 2])('a CLEAR 32 that fails at the end of the conversion (%i times)', async (times) => {
        legacy();
        await start();
        await stop();
        engine.fail = Array.from({ length: times }, () => /^CLEAR 32/);
        await pass(3000);
        expect(engine.fail).toEqual([]);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        await take('b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it('a CLEAR 30 that fails when a take wins: the next row clears it', async () => {
        legacy();
        await start();
        await stop();
        await pass(300);
        engine.fail = [/^CLEAR 30/, /^CLEAR 30/];
        await take('b');
        await pass(1000);
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
    });

    it('a CLEAR 30 that fails when another order wins: the next row clears it', async () => {
        legacy();
        await start();
        await stop();
        await pass(300);
        engine.fail = [/^CLEAR 30/, /^CLEAR 30/];
        await aether.casparPlayoutService.applyComplianceForItem!({ ...show()[2], content_type: 'none', id: 'x' } as any);
        await pass(1000);
        expect(engine.fail).toEqual([]);
        await take('b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it.each(['ask', 'load'])('a second STOP while the first still changes over (%s)', async (when) => {
        legacy();
        await start();
        await stop();
        if (when === 'load') await pass(200);
        await stop();
        await pass(3000);
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
    });

    it('a take right after the inspector took the old page away keeps its logo', async () => {
        legacy();
        await start();
        await stop();
        await pass(200);
        await aether.casparPlayoutService.clearCompliance!();
        await take('b');
        await pass(1000);
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it('a logo that is chosen during the change: the old page does not go before the new one has that logo', async () => {
        legacy();
        await start();
        await stop();
        for (let i = 0; i < 40 && !engine.log.includes('ADD 30 none'); i += 1) await pass(10);
        clean();
        const chosen = `assets/${'c'.repeat(64)}.png`;
        let logoAtTheChange;
        engine.hook = { at: /^CLEAR 32/, run: () => { logoAtTheChange = engine.layers.get(30)?.data.customLogoImage; } };
        listeners.get('graphics://station-logo')!({ payload: { customLogoSvgPath: '', customLogoImage: chosen } });
        await pass(3000);
        expect(logoAtTheChange).toBe(chosen);
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(chosen);
        expect(logos()).not.toContain(0);
    });

    it('a logo page that does not load leaves the old one alone', async () => {
        legacy();
        await start();
        await stop();
        clean();
        engine.fail = [/^ADD 30/];
        await aether.casparPlayoutService.stop();
        await pass(3000);
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        expect(screen().logos).toBe(1);
    });

    it('a deploy while nothing plays changes over at once', async () => {
        engine.files = 'old';
        await start();
        await take('a');
        await stop();
        await pass(2000);
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        engine.files = 'new';
        listeners.get('caspar://template-deployed')!({ payload: null });
        engine.screens = [];
        await pass(3000);
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(logos()).not.toContain(0);
        await deploy();
        await pass(2000);
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
    });
});

describe('a STOP that does not reach its end', () => {
    it.each(['new', 'old'] as const)('a take overtakes it and its clip is refused: no badge and no tag stay (%s files)', async (files) => {
        engine.files = files;
        await start();
        await take('a');
        engine.refuse = /^LOADBG/;
        let playing: Promise<unknown> = Promise.resolve();
        engine.hook = { at: /^CLEAR 33$/, run: () => { playing = aether.casparPlayoutService.play(show(), 1).catch(() => {}); } };
        await stop();
        await pass(6000);
        await playing;
        expect(engine.foreground).toBe('');
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
    });

    it.each(['new', 'old'] as const)('the connection goes away inside it: no badge after the next connect (%s files)', async (files) => {
        engine.files = files;
        await start();
        await take('a');
        engine.hook = { at: /^CLEAR 1-20$/, run: () => { engine.down = true; aether.isCasparConnected.value = false; } };
        await stop().catch(() => {});
        await pass(1000);
        engine.down = false;
        const connected = aether.casparPlayoutService.connect();
        await pass(500);
        await connected;
        await pass(5000);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
    });

    it('a command that fails: the page of the badge is loaded again all the same', async () => {
        await start();
        await take('a');
        engine.refuse = /^CLEAR 1-10/;
        await stop().catch(() => {});
        engine.refuse = null;
        await pass(3000);
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
    });
});

describe('a restart', () => {
    it.each([
        ['a live row', '', /^INFO 1-32$/],
        ['a clip that is not ours', 'foreign', /^INFO 1-32$/],
        ['a live row, and layer 20 does not answer either', '', /^INFO 1-(32|20)$/],
    ])('of Aether during %s, and the engine does not answer about 32: the badge stays', async (_name, foreground, refuse) => {
        await start();
        await take('a');
        engine.foreground = foreground;
        if (!foreground) engine.layers.set(20, { template: 'live', data: {}, old: false });
        engine.bootInfo = { previousHandled: false, previousCheckpoint: { onAir: null, graphics: engine.checkpoint.graphics } };
        engine.refuse = refuse;
        clean();
        await start();
        expect(sent()).not.toContain('CLEAR 32');
        expect(screen().rating).toBe('16');
    });

    it('of Aether during a clip that is not ours, with no page on 32: it is loaded', async () => {
        await start();
        await take('a');
        await stop();
        engine.foreground = 'foreign';
        engine.layers.delete(32);
        await start();
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
    });

    it.each(['fork', 'stock'] as const)('of Aether with nothing on layer 10: our own page is not taken for a clip on air (%s)', async (mode) => {
        engine.mode = mode;
        await start();
        await take('a');
        await stop();
        engine.foreground = '';
        vi.mocked(console.info).mockClear();
        await start();
        expect(vi.mocked(console.info).mock.calls.map(String).filter((line) => line.includes('Active on-air clip'))).toEqual([]);
    });

    it('of Aether, with both pages running: they are taken over as they are', async () => {
        await start();
        await take('a');
        await start();
        expect(aether.__forkTestHooks.state().currentKey).toBe('a');
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(engine.log.filter((line) => line.startsWith('ADD'))).toHaveLength(2);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(Math.max(...logos())).toBe(1);
    });

    it('of both, with a logo picture: it is put in place before the first page names it', async () => {
        await start({ connect: false });
        const image = `assets/${'a'.repeat(64)}.webp`;
        settings.updateCgAdvisoryFromDeployedPreset({ customLogoImage: image });
        const connected = aether.casparPlayoutService.connect();
        await pass(500);
        await connected;
        await pass(3000);
        await take('a');
        const log = sent();
        expect(log.filter((line) => line.startsWith('PICTURE'))).toEqual([`PICTURE ${image}`]);
        expect(log.indexOf(`PICTURE ${image}`)).toBeLessThan(log.findIndex((line) => line.startsWith('ADD 30')));
        expect(engine.layers.get(30)!.data.customLogoImage).toBe(image);
    });

    it.each(['once', 'always'] as const)('of Aether, and the engine does not answer about 30 (%s): still one logo', async (how) => {
        await start();
        await take('a');
        // The second answer is enough, also when the checkpoint does not know of the logo.
        const graphics = { ...engine.checkpoint.graphics, logoOnAir: how === 'always' };
        engine.bootInfo = { previousHandled: false, previousCheckpoint: { onAir: null, graphics } };
        engine.refuse = /^INFO 1-30$/;
        if (how === 'once') engine.hook = { at: /^INFO 1-30 again$/, run: () => { engine.refuse = null; } };
        clean();
        await start();
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(Math.max(...logos())).toBe(1);
    });

    it('of Aether, with an older page running: it stays, and the rows that wait are queued for it', async () => {
        engine.files = 'old';
        await start();
        await take('a');
        engine.files = 'new';
        clean();
        await start();
        expect(sent().filter((line) => /ADD|CLEAR 3[02]/.test(line))).toEqual([]);
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(logos()).toEqual([1]);
    });

    it('of Aether, with the badge page gone: it comes back, the logo is not touched', async () => {
        await start();
        await take('a');
        engine.layers.delete(32);
        clean();
        await start();
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        expect(sent().filter((line) => line.startsWith('ADD'))).toEqual(['ADD 32 16']);
    });

    it('of Aether after a STOP: the logo stays, and the page of 32 is loaded again', async () => {
        await start();
        await take('a');
        await stop();
        engine.bootInfo = { previousHandled: false, previousCheckpoint: { onAir: null, graphics: engine.checkpoint.graphics } };
        clean();
        await start();
        expect(sent().filter((line) => !isClipBack(line))).toEqual(['CLEAR 31', 'CLEAR 34', 'UPDATE 30 none', 'CLEAR 32', 'ADD 32 none']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(logos()).toEqual([1]);
    });

    it('of Aether during a live row: the pages are left alone', async () => {
        await start();
        await take('a');
        engine.foreground = '';
        engine.layers.set(20, { template: 'live', data: {}, old: false });
        clean();
        await start();
        expect(sent()).toEqual([]);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
    });

    it('of Aether, with a picture of the station on 30: it is not taken for our page', async () => {
        engine.layers.set(30, { template: 'picture', data: { show_station_logo: false }, old: true });
        engine.foreground = 'a';
        engine.layers.set(32, { template: 'playout/advisory', old: true, data: { rating: '16', show_tag: 'movie' } });
        await start();
        expect(on(30)).toEqual(['picture']);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
    });

    for (const plays of [true, false]) it(`of the engine while ${plays ? 'a row' : 'nothing'} plays: the crawl comes back, once`, async () => {
        await start();
        if (plays) await take('a');
        settings.updateSettings({ cgCrawlText: 'ΕΚΤΑΚΤΟ' });
        await aether.toggleCrawlTicker();
        clean();
        await restartEngine();
        expect(engine.layers.get(33)?.data).toMatchObject({ text: 'ΕΚΤΑΚΤΟ' });
        expect(sent().filter((line) => /^ADD 33/.test(line))).toHaveLength(1);
        await aether.toggleCrawlTicker();
        await pass(2000);
        clean();
        await restartEngine();
        expect(engine.layers.has(33)).toBe(false);
    });

    it('of the engine, and the crawl is switched off before the engine answers what is on 33: it stays off', async () => {
        await start();
        settings.updateSettings({ cgCrawlText: 'ΕΚΤΑΚΤΟ' });
        await aether.toggleCrawlTicker();
        engine.layers.clear();
        clean();
        const off = vi.fn(() => void aether.toggleCrawlTicker());
        engine.hook = { at: /^INFO 1-33$/, run: off };
        aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(3000);
        expect(off).toHaveBeenCalledTimes(1);
        expect(sent().filter((line) => /^ADD 33/.test(line)), sent().join(', ')).toEqual([]);
        expect(engine.layers.has(33)).toBe(false);
    });

    for (const isNoticedFirst of [true, false]) it(`of the engine, and the connection goes too, ${isNoticedFirst ? 'after' : 'before'} Aether hears of it: one crawl`, async () => {
        await start();
        await take('a');
        settings.updateSettings({ cgCrawlText: 'ΕΚΤΑΚΤΟ' });
        await aether.toggleCrawlTicker();
        clean();
        engine.layers.clear();
        engine.lines.clear();
        engine.foreground = '';
        engine.waiting = [];
        if (isNoticedFirst) aether.__forkTestHooks.engineInstanceChanged('test');
        aether.isCasparConnected.value = false;
        void aether.casparPlayoutService.connect();
        if (!isNoticedFirst) aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(8000);
        expect(engine.layers.get(33)?.data).toMatchObject({ text: 'ΕΚΤΑΚΤΟ' });
        expect(sent().filter((line) => /^ADD 33/.test(line)), sent().join(', ')).toHaveLength(1);
    });

    it('half an answer to the heartbeat is no lost connection, and nothing is loaded again', async () => {
        await start();
        settings.updateSettings({ cgCrawlText: 'ΕΚΤΑΚΤΟ' });
        await aether.toggleCrawlTicker();
        await take('a');
        await pass(3000);
        const before = JSON.stringify([...engine.layers]);
        clean();
        engine.half = /^INFO$/;
        const states: boolean[] = [];
        const stop = watch(aether.isCasparConnected, (is: boolean) => { states.push(is); }, { flush: 'sync' });
        await pass(12_000);
        stop();
        expect(engine.half, 'the answer was cut').toBeNull();
        expect(states).toEqual([]);
        expect(JSON.stringify([...engine.layers])).toBe(before);
        expect(sent().filter((line) => /^(ADD|CLEAR|PLAY)/.test(line)), sent().join(', ')).toEqual([]);
    });

    const restartEngine = async () => {
        engine.layers.clear();
        engine.lines.clear();
        engine.foreground = '';
        engine.waiting = [];
        aether.__forkTestHooks.engineInstanceChanged('test');
        await pass(5000);
    };

    it('of the engine while a row plays: both pages come back, one logo', async () => {
        await start();
        await take('a');
        clean();
        await restartEngine();
        expect(engine.foreground).toMatch(/^a/);
        event('onair', engine.foreground, 'take');
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(Math.max(...logos())).toBe(1);
    });

    it('of the engine while nothing plays: both pages come back', async () => {
        await start();
        await take('a');
        await stop();
        await restartEngine();
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
    });

    it.each([
        ['4.0', { advisoryOnAir: false, logoOnAir: true }],
        ['3.x', { advisoryOnAir: true }],
    ])('of both while the logo stood alone, with a checkpoint of %s: only the logo shows, and both pages are there', async (_version, graphics) => {
        engine.bootInfo = { previousHandled: false, previousCheckpoint: { onAir: null, graphics: { crawlActive: false, crawlText: '', ...graphics } } };
        await start();
        expect(sent().filter((line) => !isClipBack(line))).toEqual(['CLEAR 31', 'CLEAR 34', 'CLEAR 30', 'CLEAR 32', 'ADD 30 none', 'ADD 32 none']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        await take('a');
        expect(engine.log.slice(3, 7)).toEqual(['CLEAR 31', 'CLEAR 34', 'UPDATE 30 movie', 'UPDATE 32 16 row a']);
    });

    it('of both with older files: one page brings the logo back', async () => {
        engine.files = 'old';
        engine.bootInfo = { previousHandled: false, previousCheckpoint: { onAir: null, graphics: { advisoryOnAir: false, logoOnAir: true, crawlActive: false, crawlText: '' } } };
        await start();
        expect(on(30, 32)).toEqual([null, 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
    });
});

describe('a disk that does not answer when the SVGs of the station are read', () => {
    const logo = (path: string) => settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: path } });
    const drawnLogo = () => (engine.layers.get(30) ?? engine.layers.get(32))?.data.customLogoSvg;
    const never = new Promise<void>(() => {});
    /** Resolves to how long the STOP took, on the clock of the test. */
    const timedStop = async (ms: number, atMost = 50, endsBy = 350) => {
        const from = Date.now();
        let videoOff = -1;
        let done = -1;
        engine.hook = { at: /^CLEAR 1-10$/, run: () => { videoOff = Date.now() - from; } };
        void stop().then(() => { done = Date.now() - from; });
        await pass(ms);
        expect(videoOff).toBeGreaterThanOrEqual(0);
        expect(videoOff).toBeLessThanOrEqual(atMost);
        expect(done).toBeGreaterThanOrEqual(videoOff);
        expect(done).toBeLessThanOrEqual(endsBy);
    };
    /** Aether with the first logo read and row `a` on air, then a change that makes it read again. */
    const onAir = async (files: Files, change: 'path' | 'deploy') => {
        engine.files = files;
        await start({ connect: false });
        logo('first.svg');
        await aether.casparPlayoutService.connect();
        await pass(3000);
        await take('a');
        expect(drawnLogo()).toBe('<svg>first.svg</svg>');
        clean();
        return change === 'path' ? () => logo('second.svg') : () => { void aether.casparPlayoutService.reloadComplianceTemplate!(); };
    };

    it.each([['new', 'path'], ['new', 'deploy'], ['old', 'path'], ['old', 'deploy']] as const)('STOP takes video and badge off all the same (%s files, %s)', async (files, change) => {
        const again = await onAir(files, change);
        engine.disk = never;
        again();
        await pass(0);
        clean();
        await timedStop(2000);
        expect(engine.foreground).toBe('');
        expect(screen().rating).toBe('');
        expect(screen().tag).toBe('');
        if (change === 'path') {
            // The logo of before stays, in both modes, and never two of them.
            expect(screen().logos).toBe(1);
            expect(drawnLogo()).toBe('<svg>first.svg</svg>');
            expect(logos()).toEqual([1]);
        }
    });

    it.each(['new', 'old'] as const)('when it answers after the STOP, the new logo is drawn and the pages are ready (%s files)', async (files) => {
        const again = await onAir(files, 'path');
        let answer = () => {};
        engine.disk = new Promise((resolve) => { answer = resolve; });
        again();
        await timedStop(5000);
        answer();
        await pass(3000);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(drawnLogo()).toBe('<svg>second.svg</svg>');
        expect(on(32)).toEqual(['playout/advisory']);
        expect(logos()).toEqual([1]);
    });

    it.each(['new', 'old'] as const)('when it answers after the next take, the badge of that row stays (%s files)', async (files) => {
        const again = await onAir(files, 'path');
        let answer = () => {};
        engine.disk = new Promise((resolve) => { answer = resolve; });
        again();
        await timedStop(1000);
        await take('b');
        // The take did not wait, and the rows behind it are in the engine.
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(engine.waiting).toHaveLength(2);
        answer();
        await pass(3000);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(drawnLogo()).toBe('<svg>second.svg</svg>');
        cut().tell();
        await pass();
        expect(screen()).toEqual({ logos: 1, tag: 'kids', rating: '' });
        expect(drawnLogo()).toBe('<svg>second.svg</svg>');
        expect(logos()).toEqual([1]);
        expect(engine.missed).toEqual([]);
    });

    it.each(['new', 'old'] as const)('a take over a row on air goes out within the limit, with its badge (%s files)', async (files) => {
        const again = await onAir(files, 'path');
        engine.disk = never;
        again();
        const from = Date.now();
        let out = -1;
        engine.hook = { at: /^PLAY 1-10$/, run: () => { out = Date.now() - from; } };
        const items = show();
        void aether.casparPlayoutService.play(items, 1);
        await pass(1000);
        event('onair', engine.foreground, 'take');
        await pass(1000);
        expect(out).toBeGreaterThanOrEqual(0);
        expect(out).toBeLessThanOrEqual(300);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(drawnLogo()).toBe('<svg>first.svg</svg>');
        expect(engine.waiting).toHaveLength(2);
        expect(logos()).toEqual([1]);
    });

    it('stock CasparCG: STOP does not wait, and an answer after the next take leaves its badge', async () => {
        engine.mode = 'stock';
        const again = await onAir('new', 'path');
        let answer = () => {};
        engine.disk = new Promise((resolve) => { answer = resolve; });
        again();
        await timedStop(1000);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        void aether.casparPlayoutService.play(show(), 1);
        await pass(1000);
        answer();
        await pass(6000);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(logos()).toEqual([1]);
    });

    it('a take when nothing was ever read waits for a moment with the queue as it is, and the logo stays', async () => {
        await onAir('new', 'path');
        engine.disk = never;
        aether.isCasparConnected.value = false;
        await start({ connect: false });
        logo('first.svg');
        void aether.casparPlayoutService.connect();
        await pass(500);
        const waiting = [...engine.waiting];
        expect(waiting.length).toBeGreaterThan(0);
        void aether.casparPlayoutService.play(show(), 1);
        await pass(500);
        expect([engine.foreground, engine.waiting]).toEqual(['a', waiting]);
        await pass(3000);
        expect(engine.foreground).toMatch(/^b/);
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(drawnLogo()).toBe('<svg>first.svg</svg>');
    });

    it('a deploy while such a take waits, and only the read before it ends: it goes out all the same, with the logo', async () => {
        await onAir('new', 'path');
        let answer = () => {};
        engine.disk = new Promise((resolve) => { answer = resolve; });
        aether.isCasparConnected.value = false;
        await start({ connect: false });
        logo('first.svg');
        void aether.casparPlayoutService.connect();
        await pass(200);
        const waiting = [...engine.waiting];
        expect(waiting.length).toBeGreaterThan(0);
        void aether.casparPlayoutService.play(show(), 3);
        await pass(500);
        engine.disk = never;
        void aether.casparPlayoutService.reloadComplianceTemplate!();
        await pass(500);
        answer();
        await pass(3000);
        expect(engine.foreground).toMatch(/^d/);
        expect(screen().logos).toBe(1);
        expect(drawnLogo()).toBe('<svg>first.svg</svg>');
    });

    it.each([['fork', 'idle'], ['stock', 'idle'], ['stock', 'on air']] as const)('a disk that does, one page for both, and the first order to a new Aether is STOP: the logo stays all along (%s, %s)', async (mode, state) => {
        engine.mode = mode;
        await onAir('old', 'path');
        if (state === 'idle') await timedStop(2000);
        aether.isCasparConnected.value = false;
        await start({ connect: false });
        logo('first.svg');
        void aether.casparPlayoutService.connect();
        await pass(500);
        clean();
        await timedStop(2000);
        expect(logos()).toEqual([1]);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        expect(drawnLogo()).toBe('<svg>first.svg</svg>');
    });

    it.each(['new', 'old'] as const)('a disk that comes after Aether has connected: the first take has the logo (%s files)', async (files) => {
        engine.files = files;
        engine.disk = Promise.reject(new Error('no such drive'));
        engine.disk.catch(() => {});
        await start({ connect: false });
        logo('first.svg');
        void aether.casparPlayoutService.connect();
        await pass(3000);
        engine.disk = null;
        await take('a');
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        expect(drawnLogo()).toBe('<svg>first.svg</svg>');
    });

    describe('for longer than any payload waits', () => {
        const badges = (paths: Record<string, string>) => settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customRatingSvgPaths: paths } });
        const HANGS = 1e9;

        it('the row on air gets the new logo when it is read, without a cut', async () => {
            const again = await onAir('new', 'path');
            engine.slowRead = { 'second.svg': 5000 };
            again();
            void aether.casparPlayoutService.play(store.playlists[0].items, 1);
            await pass(400);
            event('onair', engine.foreground, 'take');
            await pass(50);
            expect(engine.foreground).toMatch(/^b/);
            expect(drawnLogo()).toBe('<svg>first.svg</svg>');
            await pass(6000);
            expect(engine.foreground).toMatch(/^b/);
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
            expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
            expect(logos()).toEqual([1]);
        });

        it('with one page for everything the logo waits for the next row, and nothing is drawn over this one', async () => {
            const again = await onAir('old', 'path');
            engine.slowRead = { 'second.svg': 5000 };
            again();
            aether.forkGraphicsChanged();
            await pass(4000);
            clean();
            await pass(2000);
            expect(sent().filter((line) => /^(ADD|UPDATE|CLEAR) /.test(line))).toEqual([]);
            expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
            cut().tell();
            await pass(500);
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
            expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        });

        it.each(['new', 'old'] as const)('a rating that was sent after a STOP stays when the logo is read, or fails (%s files)', async (files) => {
            for (const failRead of ['', 'second.svg']) {
                const again = await onAir(files, 'path');
                Object.assign(engine, { slowRead: { 'second.svg': 4000 }, failRead });
                again();
                void stop();
                await pass(2500);
                // As from the panel, over a live programme or with nothing on air.
                void aether.casparPlayoutService.applyComplianceForItem!(show()[0]);
                await pass(500);
                expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
                await pass(4000);
                expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
            }
        });

        it('a logo that is chosen while a row is on air comes too, and the badge does not hear of it', async () => {
            const again = await onAir('new', 'path');
            engine.slowRead = { 'second.svg': 5000 };
            again();
            listeners.get('graphics://station-logo')?.({ payload: { customLogoSvgPath: 'second.svg', customLogoImage: '' } });
            await pass(4000);
            clean();
            await pass(3000);
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
            expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        });

        it('the first take on a new engine: the logo comes as soon as it is read', async () => {
            await start({ connect: false });
            logo('first.svg');
            engine.slowRead = { 'first.svg': 4000 };
            void aether.casparPlayoutService.connect();
            void aether.casparPlayoutService.play(show(), 0);
            await pass(3500);
            if (engine.foreground) event('onair', engine.foreground, 'take');
            await pass(1500);
            expect(engine.foreground).toMatch(/^a/);
            expect(drawnLogo()).toBe('<svg>first.svg</svg>');
            expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        });

        it('the rows that wait have the new logo as soon as it is read', async () => {
            const again = await onAir('new', 'path');
            engine.slowRead = { 'second.svg': 5000 };
            again();
            aether.forkGraphicsChanged();
            await pass(4900);
            const logoInWait = () => engine.lines.get(engine.waiting[0]!)!.find((action) => action.layer === 30)!.data.customLogoSvg;
            expect(logoInWait()).not.toBe('<svg>second.svg</svg>');
            await pass(1000);
            expect(logoInWait()).toBe('<svg>second.svg</svg>');
        });

        it('a row that the engine cut to, and the ones behind it, get it too', async () => {
            const again = await onAir('new', 'path');
            cut().tell();
            await pass(1000);
            expect(engine.foreground).toMatch(/^b/);
            engine.slowRead = { 'second.svg': 5000 };
            again();
            aether.forkGraphicsChanged();
            await pass(4000);
            expect(drawnLogo()).toBe('<svg>first.svg</svg>');
            clean();
            await pass(2000);
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
            expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
            // Its texts may be over. The page of the badge does not hear of it.
            expect(sent().filter((line) => /^(ADD|UPDATE|CLEAR) /.test(line))).toEqual([expect.stringMatching(/^UPDATE 30 .*logo only/)]);
            expect(engine.lines.get(engine.waiting[0]!)!.find((action) => action.layer === 30)!.data.customLogoSvg).toBe('<svg>second.svg</svg>');
        });

        it('a picture that comes late is drawn over the row on air', async () => {
            const [first, second] = [`assets/${'a'.repeat(64)}.png`, `assets/${'b'.repeat(64)}.png`];
            await start();
            settings.updateCgAdvisoryFromDeployedPreset({ customLogoImage: first });
            await take('a');
            expect(engine.layers.get(30)!.data.customLogoImage).toBe(first);
            let arrive = () => {};
            engine.picture = new Promise((done) => { arrive = done; });
            settings.updateCgAdvisoryFromDeployedPreset({ customLogoImage: second });
            aether.forkGraphicsChanged();
            await pass(4000);
            expect(engine.layers.get(30)!.data.customLogoImage).toBe(first);
            arrive();
            await pass(1000);
            expect(engine.layers.get(30)!.data.customLogoImage).toBe(second);
            expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        });

        it.each(['new', 'old'] as const)('a logo that is read between the take and its first frame does not bring the rating of the row before (%s files)', async (files) => {
            const again = await onAir(files, 'path');
            engine.slowRead = { 'second.svg': 400 };
            again();
            void aether.casparPlayoutService.play(store.playlists[0].items, 1);
            await pass(600);
            expect(engine.foreground).toMatch(/^b/);
            event('onair', engine.foreground, 'take');
            await pass(5000);
            expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
        });

        it('nor does it take the rating off the first row of a new engine', async () => {
            await start({ connect: false });
            logo('first.svg');
            engine.slowRead = { 'first.svg': 2300 };
            void aether.casparPlayoutService.connect();
            void aether.casparPlayoutService.play(show(), 0);
            await pass(2250);
            clean();
            await pass(500);
            expect(sent().filter((line) => /^(ADD|CLEAR) /.test(line))).toEqual([]);
            event('onair', engine.foreground, 'take');
            await pass(1000);
            expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
            expect(drawnLogo()).toBe('<svg>first.svg</svg>');
        });

        it('nor when the engine has cut and did not say so yet', async () => {
            const again = await onAir('new', 'path');
            engine.slowRead = { 'second.svg': 5000 };
            again();
            aether.forkGraphicsChanged();
            await pass(4950);
            const { tell } = cut();
            await pass(200);
            tell();
            await pass(2000);
            expect(engine.foreground).toMatch(/^b/);
            expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
        });

        it('a page that STOP took off for the station stays off', async () => {
            await start({ connect: false });
            settings.updateSettings({ cgExplanationTemplate: 'station/own' });
            logo('first.svg');
            await aether.casparPlayoutService.connect();
            await pass(3000);
            await take('a');
            engine.slowRead = { 'second.svg': 4000 };
            logo('second.svg');
            aether.forkGraphicsChanged();
            await pass(500);
            void stop();
            await pass(2000);
            expect(on(30, 32)).toEqual([null, null]);
            clean();
            await pass(4000);
            expect(on(30, 32)).toEqual([null, null]);
            expect(sent().filter((line) => /^(ADD|UPDATE) /.test(line))).toEqual([]);
        });

        it('a logo and badges that come one after another after a STOP load the page once', async () => {
            const again = await onAir('new', 'path');
            let answer = () => {};
            engine.disk = new Promise((done) => { answer = done; });
            badges({ k: 'k.svg', '16': '16.svg' });
            again();
            await timedStop(3000);
            clean();
            answer();
            await pass(3000);
            expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
            expect(sent().filter((line) => /^ADD /.test(line))).toHaveLength(1);
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
        });

        it('after a STOP a badge that fails does nothing while the logo is still read', async () => {
            const again = await onAir('new', 'path');
            engine.slowRead = { 'second.svg': HANGS, 'k.svg': 4000 };
            engine.failRead = 'k.svg';
            badges({ k: 'k.svg' });
            again();
            await timedStop(3000);
            clean();
            await pass(5000);
            expect(sent().filter((line) => /^(ADD|UPDATE|CLEAR) /.test(line))).toEqual([]);
        });

        it('a badge that was read does not stand for a logo that was not: the first take waits for it', async () => {
            await start({ connect: false });
            logo('first.svg');
            badges({ '16': 'k.svg' });
            engine.slowRead = { 'first.svg': 1500 };
            const seen: unknown[] = [];
            void aether.casparPlayoutService.connect();
            void aether.casparPlayoutService.play(show(), 0);
            for (let i = 0; i < 40; i += 1) {
                await pass(50);
                if (engine.foreground && engine.layers.has(30)) seen.push(drawnLogo());
            }
            expect(new Set(seen)).toEqual(new Set(['<svg>first.svg</svg>']));
        });

        it('a badge that never comes holds back neither the new logo of the rows that wait nor that of a STOP', async () => {
            const again = await onAir('new', 'path');
            engine.slowRead = { 'k.svg': HANGS, 'second.svg': 1000 };
            badges({ k: 'k.svg' });
            again();
            aether.forkGraphicsChanged();
            await pass(6000);
            const lines = engine.lines.get(engine.waiting[0]!)!;
            expect(lines.find((action) => action.layer === 30)!.data.customLogoSvg).toBe('<svg>second.svg</svg>');
            await timedStop(5000, 50, 2100);
            expect(drawnLogo()).toBe('<svg>second.svg</svg>');
            expect(on(32)).toEqual(['playout/advisory']);
            expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        });

        it('a read that fails late ends the STOP all the same', async () => {
            const again = await onAir('new', 'path');
            let fail = (_: Error) => {};
            engine.disk = new Promise((_, reject) => { fail = reject; });
            again();
            await timedStop(3000);
            expect(on(32)).toEqual([null]);
            fail(new Error('gone'));
            await pass(3000);
            expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
            expect(drawnLogo()).toBe('<svg>first.svg</svg>');
        });

        it('a station with only a picture: a take waits 300 ms for the next one, not longer', async () => {
            await start();
            settings.updateCgAdvisoryFromDeployedPreset({ customLogoImage: `assets/${'a'.repeat(64)}.png` });
            await take('a');
            engine.picture = never;
            settings.updateCgAdvisoryFromDeployedPreset({ customLogoImage: `assets/${'b'.repeat(64)}.png` });
            const from = Date.now();
            let out = -1;
            engine.hook = { at: /^PLAY 1-10$/, run: () => { out = Date.now() - from; } };
            void aether.casparPlayoutService.play(show(), 1);
            await pass(3000);
            expect(out).toBeGreaterThanOrEqual(0);
            expect(out).toBeLessThanOrEqual(350);
        });
    });

    it.each([/^QUEUE CLEAR/, /^LOADBG/, /^ONAIR/])('the row on air is taken again, and its queue is not filled before it plays (at %s)', async (at) => {
        await onAir('new', 'path');
        clean();
        let asked = false;
        engine.hook = { at, run: () => { asked = true; aether.forkGraphicsChanged(); } };
        await take('a');
        await pass(1000);
        expect(asked).toBe(true);
        expect(engine.foreground).toMatch(/^a:t/);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        const orders = sent().filter((line) => /^(QUEUE CLEAR|QUEUE 1-10|LOADBG|PLAY)/.test(line)).map((line) => line.split(' ')[0]);
        expect(orders.slice(0, 3)).toEqual(['QUEUE', 'LOADBG', 'PLAY']);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['b', 'c']);
    });

    it.each([0, 3, 6, 12, 20])('nor by one that was asked for just before, and waits for the same file (after %i ms)', async (after) => {
        const again = await onAir('new', 'path');
        engine.slowRead = { 'second.svg': 100 };
        engine.delay = 8;
        again();
        void aether.casparPlayoutService.play(store.playlists[0].items, 0);
        await pass(after);
        aether.forkGraphicsChanged();
        await pass(1500);
        expect(engine.foreground).toMatch(/^a:t/);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['b', 'c']);
    });

    it('a take whose file hangs does not keep the queue of the row that a reconnect finds', async () => {
        await onAir('new', 'path');
        engine.hangFile = 'D:/media/a.mp4';
        void aether.casparPlayoutService.play(store.playlists[0].items, 0);
        await pass(1000);
        aether.isCasparConnected.value = false;
        engine.down = true;
        await pass(3000);
        engine.down = false;
        engine.hangFile = '';
        void aether.casparPlayoutService.connect();
        await pass(8000);
        const [a, b, , d] = store.playlists[0].items;
        store.playlists[0].items = [a, d, b];
        void aether.casparPlayoutService.refreshQueue!(store.playlists[0].items);
        await pass(3000);
        expect(engine.foreground).toMatch(/^a/);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['d', 'b']);
    });

    it('a take of the row on air that hangs does not leave a row in the queue that was taken out', async () => {
        await onAir('new', 'path');
        engine.hangFile = 'D:/media/a.mp4';
        void aether.casparPlayoutService.play(store.playlists[0].items, 0);
        await pass(500);
        const [a, , c, d] = store.playlists[0].items;
        store.playlists[0].items = [a, c, d];
        void aether.casparPlayoutService.refreshQueue!(store.playlists[0].items);
        await pass(5000);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['c', 'd']);
    });

    it.each([
        ['the preparation', 'prepare_caspar_media_path D:/media/a.mp4', [2800, 2900, 2940, 2950, 2960, 2970, 2980, 2990, 3000, 3020, 3100]],
        ['what follows its LOADBG', 'caspar_fork_onair', [2500, 3500, 8000]],
    ])('a slow take of the row on air goes out after an edit, also when %s takes about as long as the hold', async (_, call, times) => {
        for (const ms of times) {
            await onAir('new', 'path');
            engine.delay = 8;
            engine.slowCall = { [call]: ms };
            void aether.casparPlayoutService.play(store.playlists[0].items, 0);
            await pass(500);
            aether.forkGraphicsChanged();
            await pass(ms + 100);
            engine.slowCall = {};
            await pass(3000);
            expect(engine.foreground, `${ms}`).toMatch(/^a:t/);
            aether.isCasparConnected.value = false;
            Object.assign(engine, { delay: 0, foreground: '', waiting: [] });
        }
    });

    it('a take that hangs does not hold back the queue of the row that came by itself', async () => {
        await onAir('new', 'path');
        engine.hangFile = 'D:/media/a.mp4';
        void aether.casparPlayoutService.play(store.playlists[0].items, 0);
        await pass(500);
        cut().tell();
        // The take has 3 s for its file. Then Aether follows the row that is on air, without a take of it.
        clean();
        await pass(3000);
        expect(engine.log).not.toContain('PLAY 1-10');
        expect(engine.foreground).toMatch(/^b/);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['c', 'd']);
    });

    it.each([20, 40, 60, 80, 100])('a take while Aether connects, with a logo that was never read, goes out (after %i ms)', async (after) => {
        await onAir('old', 'path');
        aether.isCasparConnected.value = false;
        await start({ connect: false });
        settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: 'first.svg' } });
        engine.slowRead = { 'first.svg': 800 };
        engine.delay = 10;
        void aether.casparPlayoutService.connect();
        await pass(after);
        void aether.casparPlayoutService.play(show(), 2);
        await pass(6000);
        expect(engine.foreground).toMatch(/^c/);
    });

    it('a new badge that is slow holds a take for 300 ms, not longer', async () => {
        await onAir('new', 'path');
        settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customRatingSvgPaths: { '16': 'k.svg' } } });
        engine.slowRead = { 'k.svg': 1500 };
        const from = Date.now();
        let out = -1;
        engine.hook = { at: /^PLAY 1-10$/, run: () => { out = Date.now() - from; } };
        void aether.casparPlayoutService.play(store.playlists[0].items, 1);
        await pass(2000);
        expect(out).toBeGreaterThanOrEqual(0);
        expect(out).toBeLessThanOrEqual(350);
    });

    it('a take whose file hangs does not hold back the queue of the next take', async () => {
        await onAir('new', 'path');
        engine.hangFile = 'D:/media/a.mp4';
        void aether.casparPlayoutService.play(store.playlists[0].items, 0);
        await pass(1000);
        engine.hangFile = '';
        await take('b');
        await pass(1000);
        expect(engine.foreground).toMatch(/^b/);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['c', 'd']);
    });

    it('a take that is refused for good leaves the queue of the row on air filled', async () => {
        await onAir('new', 'path');
        engine.refuse = /^LOADBG a/;
        engine.hook = { at: /^LOADBG/, run: () => aether.forkGraphicsChanged() };
        void aether.casparPlayoutService.play(store.playlists[0].items, 0).catch(() => {});
        await pass(8000);
        expect(engine.foreground).toMatch(/^a/);
        expect(engine.waiting.map((tag) => tag.split(':')[0])).toEqual(['b', 'c']);
    });

    it.each(['new', 'old'] as const)('a take right behind the STOP: its clip is not cleared (%s files)', async (files) => {
        const again = await onAir(files, 'path');
        engine.disk = never;
        again();
        await pass(0);
        clean();
        void stop();
        void aether.casparPlayoutService.play(show(), 1);
        await pass(1000);
        const log = sent();
        expect(log).toContain('CLEAR 1-10');
        expect(log.lastIndexOf('CLEAR 1-10')).toBeLessThan(log.findIndex((line) => line.startsWith('LOADBG b')));
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
    });

    it('when it answers, the rows that wait are queued again with the new logo, before any cut', async () => {
        const again = await onAir('new', 'path');
        let answer = () => {};
        engine.disk = new Promise((resolve) => { answer = resolve; });
        again();
        // As the settings do after a save.
        aether.forkGraphicsChanged();
        await pass(1000);
        const logoOf = (tag: string) => engine.lines.get(tag)!.find((action) => action.layer === 30)!.data.customLogoSvg;
        expect(logoOf(engine.waiting[0]!)).toBe('<svg>first.svg</svg>');
        answer();
        await pass(3000);
        expect(engine.foreground).toBe('a');
        expect(logoOf(engine.waiting[0]!)).toBe('<svg>second.svg</svg>');
    });

    it.each(['new', 'old'] as const)('STOP when nothing was ever read: no badge stays, and no logo that is not ours comes (%s files)', async (files) => {
        await onAir(files, 'path');
        // Another Aether, on the engine as it is.
        aether.isCasparConnected.value = false;
        engine.disk = never;
        await start({ connect: false });
        logo('first.svg');
        void aether.casparPlayoutService.connect();
        await pass(3000);
        clean();
        await timedStop(2000, 350);
        expect(screen().rating).toBe('');
        // One page for both has to go, the logo on its own stays.
        expect(screen().logos).toBe(files === 'new' ? 1 : 0);
        if (files === 'new') expect(drawnLogo()).toBe('<svg>first.svg</svg>');
    });
});

describe('a take right behind a STOP', () => {
    /** Row `a` is on air, and the drawing of the logo, which was never read, takes `disk` ms. */
    const onAir = async (disk: number, { files = 'new' as Files, mode = 'fork' as 'fork' | 'stock' } = {}) => {
        engine.files = files;
        engine.mode = mode;
        await start();
        await take('a');
        engine.slowRead = { 'logo.svg': disk };
        engine.worker = 20;
        settings.updateSettings({ cgAdvisoryConfig: { ...settings.cgAdvisoryConfig, customLogoSvgPath: 'logo.svg' } });
        clean();
    };
    const play = (id: string) => {
        const items = show();
        store.playlists[0].items = items;
        void aether.casparPlayoutService.play(items, items.findIndex((it) => it.id === id));
    };
    /** Everything about the video since the row went on air: what loads or plays, and the two clears. */
    const video = () => engine.log.filter((line) => /^(CLEAR 1-|LOADBG [a-d]|PLAY)/.test(line)).map((line) => line.replace(/:t\d+$/, ''));
    const settle = async () => {
        await pass(3500);
        if (engine.mode === 'fork' && engine.foreground) event('onair', engine.foreground, 'take');
        await pass(1500);
    };
    /** Row `b` is on air with its own graphics, and nothing of the STOP came behind it. */
    const isOnAir = (id = 'b') => {
        const [tag, rating] = id === 'b' ? ['news', '12'] : ['', '18'];
        expect(screen()).toEqual({ logos: 1, tag, rating });
        expect(rowOnAir()).toBe(id);
        if (engine.mode === 'fork') expect(engine.waiting).toEqual(id === 'b' ? ['c', 'd'] : []);
        const clears = engine.log.lastIndexOf('CLEAR 1-20');
        const loads = engine.log.findIndex((line, at) => at > engine.log.indexOf('CLEAR 1-10') && /^(LOADBG|PLAY)/.test(line));
        expect(clears).toBeGreaterThan(engine.log.indexOf('CLEAR 1-10'));
        expect(loads).toBeGreaterThan(clears);
    };
    const cases = [50, 300, 2000].flatMap((disk) => (['new', 'old'] as const)
        .flatMap((files) => (['fork', 'stock'] as const).map((mode) => [disk, files, mode] as const)));

    it.each(cases)('STOP and a take, the drawing takes %i ms (%s files, %s)', async (disk, files, mode) => {
        await onAir(disk, { files, mode });
        void stop();
        await pass(10);
        play('b');
        await settle();
        expect(video().slice(0, 2)).toEqual(['CLEAR 1-10', 'CLEAR 1-20']);
        isOnAir();
    });

    it.each(cases)('STOP and two takes, the drawing takes %i ms (%s files, %s)', async (disk, files, mode) => {
        await onAir(disk, { files, mode });
        void stop();
        await pass(10);
        play('d');
        await pass(20);
        play('b');
        await settle();
        expect(video().slice(0, 2)).toEqual(['CLEAR 1-10', 'CLEAR 1-20']);
        isOnAir();
    });

    it.each(cases)('a take, STOP and a take, the drawing takes %i ms (%s files, %s)', async (disk, files, mode) => {
        await onAir(disk, { files, mode });
        play('d');
        await pass(10);
        void stop();
        await pass(10);
        play('b');
        await settle();
        isOnAir();
    });

    it.each((['new', 'old'] as const).flatMap((files) => (['fork', 'stock'] as const).map((mode) => [files, mode] as const)))('STOP and a live row: the clear of layer 20 comes before it (%s files, %s)', async (files, mode) => {
        await onAir(50, { files, mode });
        const items = [row('live', '12', 'news', { type: 'live', path: 'route://2-1' })];
        void stop();
        store.playlists[0].items = items;
        void aether.casparPlayoutService.play(items, 0);
        await settle();
        expect(engine.live).toBe(true);
        expect(engine.foreground).toBe('');
        expect(screen()).toEqual({ logos: 1, tag: 'live', rating: '12' });
    });

    it.each(cases)('STOP and a take that is tried again, the drawing takes %i ms (%s files, %s)', async (disk, files, mode) => {
        await onAir(disk, { files, mode });
        void stop();
        store.selectedItemId = 'b';
        void aether.casparPlayoutService.take!();
        await settle();
        isOnAir();
    });

    it.each(['fork', 'stock'] as const)('the connection is lost at the first clear and the second goes through: the reconnect still runs (%s)', async (mode) => {
        await onAir(0, { mode });
        await pass(500);
        const { invoke } = await import('@tauri-apps/api/core');
        const handshakes = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'caspar_engine_detect').length;
        const before = handshakes();
        engine.lost = /^CLEAR 1-10$/;
        void stop().catch(() => {});
        await pass(5000);
        expect(engine.log).toContain('CLEAR 1-20');
        expect(handshakes()).toBeGreaterThan(before);
    });

    it('a STOP whose graphics fail takes the video off all the same', async () => {
        await onAir(0);
        await pass(500);
        const service = aether.casparPlayoutService;
        vi.spyOn(service, 'clearOverlays').mockRejectedValueOnce(new Error('no'));
        await expect(Promise.all([service.stop(), pass(1000)])).rejects.toThrow('no');
        expect(engine.foreground).toBe('');
    });

    it('STOP itself does not wait for the take', async () => {
        await onAir(2000);
        const from = Date.now();
        let off = -1;
        engine.hook = { at: /^CLEAR 1-10$/, run: () => { off = Date.now() - from; } };
        void stop();
        await pass(10);
        play('b');
        await settle();
        expect(off).toBeGreaterThanOrEqual(0);
        expect(off).toBeLessThanOrEqual(400);
    });

    it('a STOP that the engine holds up: the take waits a second, clears the layers itself, and the STOP does not do it again', async () => {
        await onAir(0);
        engine.slowCall = { caspar_clear_layer: 1500 };
        const from = Date.now();
        void stop();
        await pass(10);
        play('b');
        let out = -1;
        engine.hook = { at: /^PLAY 1-10$/, run: () => { out = Date.now() - from; } };
        await pass(1300);
        expect(out).toBeGreaterThan(1000);
        engine.slowCall = {};
        event('onair', engine.foreground, 'take');
        await pass(6000);
        expect(video().filter((line) => line === 'CLEAR 1-10')).toHaveLength(1);
        expect(rowOnAir()).toBe('b');
    });

    it('a take without a STOP before it waits for nothing', async () => {
        await onAir(0);
        await pass(500);
        const from = Date.now();
        let out = -1;
        engine.hook = { at: /^PLAY 1-10$/, run: () => { out = Date.now() - from; } };
        play('b');
        await settle();
        expect(out).toBeLessThanOrEqual(100);
        expect(video()).toEqual(['LOADBG b', 'PLAY 1-10']);
    });
});

describe('stock CasparCG', () => {
    it('has the same pages, sent by Aether', async () => {
        engine.mode = 'stock';
        await start();
        clean();
        await take('a');
        expect(on(30, 32)).toEqual(['playout/logo', 'playout/advisory']);
        expect(screen()).toEqual({ logos: 1, tag: 'movie', rating: '16' });
        clean();
        await stop();
        await pass(2000);
        expect(sent()).toEqual(STOP_SPLIT);
        expect(screen()).toEqual({ logos: 1, tag: '', rating: '' });
        await take('b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(logos()).toEqual([1]);
    });
    const source = (isUp: boolean) => { if (isUp) engine.layers.set(20, { template: 'live', data: {}, old: false }); else engine.layers.delete(20); };
    const [TAG_ON, TAG_OFF] = [true, false].map((isSeen) => `CG 1-30 INVOKE 1 "${underLiveRule(isSeen)}"`) as [string, string];
    const underLive = async () => {
        engine.mode = 'stock';
        await start();
        settings.updateSettings({ liveInputSourceName: 'STUDIO' });
        await take('a');
        clean();
        void aether.casparPlayoutService.cutToLive!();
        await pass(100);
        expect(sent()).toEqual(['CLEAR 1-20', 'PLAY 1-20 STUDIO']);
    };
    it('hides the badge under the Live button by the clock, and shows it before the source is off', async () => {
        await underLive();
        source(true);
        await pass(700);
        expect(sent()).toEqual([]);
        await pass(500);
        expect(sent().sort()).toEqual([TAG_OFF, 'MIXER 1-32 OPACITY 0']);
        void aether.casparPlayoutService.returnFromLive!();
        await pass(100);
        source(false);
        // The show tag comes after it: nothing waits for that order.
        expect(sent()).toEqual(['MIXER 1-32 OPACITY 1', 'CLEAR 1-20', 'MIXER 1-32 OPACITY 1', TAG_ON]);
        await pass(5000);
        expect(sent()).toEqual([]);
    });
    it('a source that never opens leaves the badge', async () => {
        await underLive();
        await pass(5000);
        const lines = sent();
        expect(lines).not.toContain('MIXER 1-32 OPACITY 0');
        expect(lines).not.toContain(TAG_OFF);
    });
    it('a source that goes away by itself: a look finds it, and the badge is back', async () => {
        await underLive();
        source(true);
        await pass(3000);
        clean();
        source(false);
        await pass(700);
        expect(sent()).toEqual(['MIXER 1-32 OPACITY 1', TAG_ON]);
    });
});

describe('the crawl', () => {
    beforeEach(async () => {
        await start();
        settings.updateSettings({ cgCrawlText: 'ΕΚΤΑΚΤΟ' });
    });

    it('switched on again within the second that the old one takes to leave: it stays', async () => {
        await aether.toggleCrawlTicker();
        await aether.toggleCrawlTicker();
        await pass(500);
        await aether.toggleCrawlTicker();
        await pass(3000);
        expect(settings.cgCrawlActive).toBe(true);
        expect(engine.layers.has(33)).toBe(true);
        await aether.toggleCrawlTicker();
        await pass(900);
        expect(engine.layers.has(33)).toBe(true);
        await pass(200);
        expect(engine.layers.has(33)).toBe(false);
    });

    it('a STOP in that second, then a new crawl', async () => {
        await aether.toggleCrawlTicker();
        await aether.toggleCrawlTicker();
        await stop();
        await aether.toggleCrawlTicker();
        await pass(3000);
        expect(engine.layers.has(33)).toBe(true);
    });

    /** The next command that matches is answered only when `answer` runs. */
    const slow = (at: RegExp) => {
        let answer = () => {};
        engine.late = { at, until: new Promise<void>((done) => { answer = done; }) };
        return answer;
    };

    it('a STOP while the engine has not answered the start yet: it is off, and so is the button', async () => {
        const answer = slow(/^ADD 33/);
        const starting = aether.toggleCrawlTicker();
        await pass(50);
        await stop();
        answer();
        await starting;
        expect(engine.layers.has(33)).toBe(false);
        expect(settings.cgCrawlActive).toBe(false);
    });

    it('two clicks while the engine is slow to answer the first, then a new crawl: it stays', async () => {
        await aether.toggleCrawlTicker();
        const answer = slow(/^STOP 33/);
        const leaving = aether.toggleCrawlTicker();
        await pass(50);
        await aether.toggleCrawlTicker();
        answer();
        await leaving;
        await pass(3000);
        expect(settings.cgCrawlActive).toBe(true);
        expect(engine.layers.has(33)).toBe(true);
    });

    it('sends the text alone, unless something else is set', async () => {
        clean();
        await aether.toggleCrawlTicker();
        await aether.updateCrawlTickerText();
        expect(sent()).toEqual(['ADD 33 {"text":"ΕΚΤΑΚΤΟ"}', 'UPDATE 33 {"text":"ΕΚΤΑΚΤΟ"}']);
        await aether.toggleCrawlTicker();
        await pass(2000);
        settings.updateSettings({ cgCrawlBadge: 'ΔΕΛΤΙΟ', cgCrawlSpeed: 90, cgCrawlEmergency: true });
        clean();
        await aether.toggleCrawlTicker();
        await aether.updateCrawlTickerText();
        const all = '{"text":"ΕΚΤΑΚΤΟ","badge":"ΔΕΛΤΙΟ","speed":90,"emergency":true}';
        expect(sent()).toEqual([`ADD 33 ${all}`, `UPDATE 33 ${all}`]);
    });

    it('takes back what the page on air was told, and a new page starts from the text', async () => {
        const plain = { cgCrawlBadge: '', cgCrawlSpeed: 0, cgCrawlEmergency: false };
        settings.updateSettings({ cgCrawlBadge: 'ΔΕΛΤΙΟ', cgCrawlSpeed: 90, cgCrawlEmergency: true });
        await aether.toggleCrawlTicker();
        settings.updateSettings(plain);
        clean();
        await aether.updateCrawlTickerText();
        await aether.updateCrawlTickerText();
        const back = 'UPDATE 33 {"text":"ΕΚΤΑΚΤΟ","badge":"LIVE","speed":120,"emergency":false}';
        expect(sent()).toEqual([back, back]);
        await aether.toggleCrawlTicker();
        await pass(2000);
        clean();
        await aether.toggleCrawlTicker();
        expect(sent()).toEqual(['ADD 33 {"text":"ΕΚΤΑΚΤΟ"}']);
    });

    it('a new engine gets everything back', async () => {
        settings.updateSettings({ cgCrawlBadge: 'ΔΕΛΤΙΟ', cgCrawlSpeed: 90, cgCrawlEmergency: true });
        await aether.toggleCrawlTicker();
        const before = engine.layers.get(33);
        aether.isCasparConnected.value = false;
        engine.layers.clear();
        const connected = aether.casparPlayoutService.connect();
        await pass(500);
        await connected;
        await pass(3000);
        expect(engine.layers.get(33)).toEqual(before);
        expect(before!.data).toEqual({ text: 'ΕΚΤΑΚΤΟ', badge: 'ΔΕΛΤΙΟ', speed: 90, emergency: true });
    });

    it('a new Aether finds its crawl on air, and can still take the emergency back', async () => {
        settings.updateSettings({ cgCrawlEmergency: true });
        await aether.toggleCrawlTicker();
        const page = engine.layers.get(33);
        const { cgCrawlText, cgCrawlEmergency, cgCrawlActive } = settings;
        setActivePinia(createPinia());
        await start({ connect: false });
        settings.updateSettings({ cgCrawlText, cgCrawlEmergency, cgCrawlActive });
        clean();
        const connected = aether.casparPlayoutService.connect();
        await pass(500);
        await connected;
        await pass(3000);
        expect(engine.layers.get(33)).toBe(page);
        settings.updateSettings({ cgCrawlEmergency: false });
        clean();
        await aether.updateCrawlTickerText();
        expect(sent()).toEqual(['UPDATE 33 {"text":"ΕΚΤΑΚΤΟ","emergency":false}']);
    });
});

describe('the graphics of the bar, which Rust keeps', () => {
    const DOWN = ['graphics_all_down', { stop: true }];
    const CHECK = ['graphics_reconcile', {}];

    it('are checked once at every connect and after a deploy', async () => {
        await start();
        expect(engine.bar.splice(0)).toEqual([CHECK]);
        listeners.get('caspar://template-deployed')!({ payload: {} });
        await pass(1000);
        expect(engine.bar).toEqual([CHECK]);
    });

    it.each(['fork', 'stock'] as const)('stay as they are when rows change, and come down with STOP: %s mode', async (mode) => {
        engine.mode = mode;
        await start();
        engine.bar = [];
        clean();
        await take('a');
        if (mode === 'fork') cut().tell();
        await pass();
        await take('d');
        await aether.casparPlayoutService.clearCompliance?.();
        const reloaded = aether.casparPlayoutService.reloadComplianceTemplate?.();
        await pass(1000);
        await reloaded;
        expect(engine.bar).toEqual([]);
        await stop();
        expect(engine.bar).toEqual([DOWN]);
        // No command and no line of a row names their layers.
        const all = JSON.stringify([sent(), [...engine.lines.values()]]);
        expect(all).toContain('32');
        expect(all).not.toMatch(/\b1?-?3[678]\b/);
    });

    it('are seen on air with every heartbeat that is answered, and not with one that fails', async () => {
        await start();
        engine.seen = 0;
        await pass(15_000);
        expect(engine.seen).toBe(3);
        engine.refuse = /^INFO$/;
        await pass(15_000);
        expect(engine.seen).toBe(3);
        engine.refuse = null;
        engine.down = true;
        await pass(15_000);
        expect(engine.seen).toBe(3);
        // Connected again: the check comes before the next heartbeat.
        engine.bar = [];
        engine.down = false;
        for (let i = 0; i < 600 && engine.seen === 3; i += 1) await pass(100);
        expect(engine.seen).toBe(4);
        expect(engine.bar).toEqual([CHECK]);
    });

    it('are forgotten with a STOP while the engine is away', async () => {
        await start({ connect: false });
        await stop();
        expect(engine.bar).toEqual([DOWN]);
    });

    describe.each(['fork', 'stock'] as const)('stay when a playback ends without the operator: %s mode', (mode) => {
        const endOfClip = () => aether.advanceNext(true, aether.__forkTestHooks.state().currentKey);
        const atRest = () => pass(mode === 'stock' ? 5000 : 500);
        beforeEach(async () => {
            engine.mode = mode;
            await start();
            settings.updateSettings({ forkFillOnDry: false });
            await take('a');
            engine.bar = [];
            clean();
        });
        /** The playback stopped as ever, and nothing named the layers of the bar. */
        const isOnlyThePlaybackGone = (hasStopped = true) => {
            const all = JSON.stringify([sent(), [...engine.lines.values()]]);
            if (hasStopped) expect(all).toContain('CLEAR 1-10');
            else expect(all).not.toContain('CLEAR 1-10');
            if (hasStopped) expect(all).toContain('CLEAR 33');
            expect(all).not.toMatch(/\b1?-?3[678]\b/);
            expect(engine.bar).toEqual([]);
        };

        it('a row of another playlist is played', async () => {
            store.setPlaylistOnAir(store.playlists[0].id, 0);
            store.createPlaylist();
            store.playlists[1].items = [row('z', '12', 'news')];
            const playing = store.playFromIndex(0);
            await atRest();
            await playing;
            await atRest();
            expect(store.onAirPlaylistId).toBe(store.playlists[1].id);
            expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
            // Our engine cuts to it, without a STOP.
            isOnlyThePlaybackGone(mode === 'stock');
        });

        it('the rundown ends', async () => {
            await take('d');
            clean();
            const ending = endOfClip();
            await atRest();
            await ending;
            expect(aether.isCasparPlaying.value).toBe(false);
            isOnlyThePlaybackGone();
        });

        it('the last row is in error', async () => {
            const last = [row('a'), row('b', 'none', 'none', { ingestorStatus: 'error' })];
            await take('a', last);
            clean();
            const ending = endOfClip();
            await atRest();
            await ending;
            expect(aether.isCasparPlaying.value).toBe(false);
            isOnlyThePlaybackGone();
        });

        it('but come down with Disconnect', async () => {
            const leaving = aether.casparPlayoutService.disconnect();
            await atRest();
            await leaving;
            expect(engine.bar).toEqual([DOWN]);
        });

        it('a Disconnect that ends late leaves the connection that was asked for meanwhile', async () => {
            engine.delay = 200;
            const leaving = aether.casparPlayoutService.disconnect();
            await pass(100);
            const connecting = aether.casparPlayoutService.connect!();
            await atRest();
            engine.delay = 0;
            await atRest();
            await Promise.all([leaving, connecting]);
            expect(aether.isCasparConnected.value).toBe(true);
        });
    });

    // Settings, Stop Server waits 3 s for the Disconnect and ends the engine. What is left of the
    // Disconnect goes on by itself, and must not reach what the next engine plays.
    const from = [null, 'caspar_clear_layer', 'caspar_cg_update'];
    it.each(from.flatMap((first) => [200, 1000, 2500, 5000, 9000].map((ms) => [first, ms] as const)))('an engine that hangs, Stop, Start and PLAY: what was left of the Disconnect takes nothing off (it hangs from %s, Start after %i ms)', async (first, ms) => {
        await start();
        await take('a');
        let end!: (why: Error) => void;
        engine.hung = new Promise<never>((_, reject) => { end = reject; });
        engine.hung.catch(() => {});
        engine.hungFrom = first;
        const leaving = aether.casparPlayoutService.disconnect();
        await pass(3000);
        expect(engine.hungFrom).toBeNull();
        aether.casparPlayoutService.engineEnds!();
        engine.hung = null;
        engine.closed = true;
        end(new Error('connection lost'));
        await pass(ms);
        Object.assign(engine, { closed: false, layers: new Map(), foreground: '', waiting: [], lines: new Map(), live: false });
        const connecting = aether.casparPlayoutService.connect!();
        await pass(300);
        const items = show();
        const playing = aether.casparPlayoutService.play(items, 1);
        await pass(3000);
        clean();
        await pass(20_000);
        await Promise.all([leaving, connecting, playing]);
        expect(rowOnAir()).toBe('b');
        expect(screen()).toEqual({ logos: 1, tag: 'news', rating: '12' });
        expect(sent().filter((text) => /CLEAR/.test(text))).toEqual([]);
        expect(aether.isCasparConnected.value).toBe(true);
    });

    it('come down only from the two STOP buttons and from Disconnect', () => {
        const read = (file: string) => readFileSync(file, 'utf8');
        for (const file of ['src/App.vue', 'src/components/RundownList.vue']) expect(read(file).match(/stopFromScreen/g)).toEqual(['stopFromScreen', 'stopFromScreen']);
        const calls = ['src/App.vue', 'src/components/RundownList.vue', 'src/stores/rundown.ts', 'src/services/caspar.ts', 'src/services/playRow.ts'].map((file) => {
            const code = read(file);
            return [...code.matchAll(/(?:const (\w+) = async|async (?:function )?(\w+)\()|\.stop\(\{ lowerGraphics: true \}\)/g)]
                .flatMap((match, i, all) => (match[0].startsWith('.stop') ? [all[i - 1]![1] ?? all[i - 1]![2]] : []));
        });
        expect(calls).toEqual([[], [], [], ['disconnect'], ['stopFromScreen']]);
    });
});

/**
 * The program channel of our CasparCG fork for tests about timing, on fake timers: one AMCP
 * connection that answers in order, a take that needs some frames to start, clips that end by
 * themselves and cut to the queue, `ONAIR` lines that run on the first frame, and events that
 * reach Aether later, in order. After `PLAYOUT-FORK.md` §3 and §4.
 */
interface Clip { tag: string; auto: boolean; ms: number; lines: any[]; shown: boolean }
export interface EngineReport { seq: number; kind: string; tag: string; frame: number; timeMs: number; reason: string }

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** The same numbers for the same seed. */
export const seeded = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
};

export class ForkEngine {
    /** The logical foreground: a take that starts counts. */
    foreground: Clip | null = null;
    waiting: Clip[] = [];
    /** What layer 10 shows: the row before, until a take has its first frame. */
    picture = '';
    /** What plays on layer 20, over the clip. */
    live = '';
    /** Of layer 10, whatever plays there. */
    volume = 1;
    /** The longest time that layer 10 was seen and not heard. */
    longestSilence = 0;
    private silentSince = 0;
    /** `MIXER 1-10 VOLUME 1` gets no answer, or is refused. */
    refusesSound = () => false;
    /** The badge that goes with the first frame of a live source is not drawn, though the engine said yes. */
    losesLiveBadge = () => false;
    /** What should go with the first frame of a live source gets no answer, and does not run. */
    refusesLiveLines: (lines: any[]) => boolean = () => false;
    /** No page on layer 32 any more. The engine says yes to a line that updates it all the same, and nothing is drawn. */
    hasLostPage = false;
    /** How long its yes to the badge takes to come back. */
    badgeAnswerMs = 0;
    /** How long the question about what plays waits for its answer. */
    probeAnswerMs = 0;
    losesProbe = false;
    /** How long the file of a drawing is on its way, as from a slow share. */
    svgReadMs = 0;
    /** From `PLAY 1-20` to the first frame of the source. */
    liveStartMs = 40;
    /** Aether is told what leaves layer 20. */
    tellLeft: (tag: string) => void = () => {};
    /** The source on layer 20 that is seen: it has had its first frame. */
    get liveSeen() { return this.source?.shown ? this.live.replace('DECKLINK ', '') : ''; }
    /** The rating that the page on layer 32 has. */
    page = '';
    /** Of layer 32, whatever its page draws. */
    opacity = 1;
    /** The longest time that a clip was seen without the badge that its page has. */
    longestBare = 0;
    private bareSince = 0;
    /** The rating that is seen. */
    get badge() { return this.isBadgeSeen ? this.page : ''; }
    /** One page draws the logo too: it hides the badge itself, until it is loaded again. */
    hidesItself = false;
    /** The files of the logo and the badges cannot be read. */
    failsSvg = false;
    /** The templates can draw the logo on a page of its own. */
    hasSplit = true;
    /** The logo has a page of its own, on 30. */
    hasLogoPage = false;
    /** The page of the logo does not draw the show tag. */
    hidesTag = false;
    /** The page of the logo does not take the order about its show tag. */
    refusesTag = false;
    /** How long the engine holds that order, and all that comes behind it. */
    tagHoldMs = 0;
    /** The lines for one tag go one at a time, each after the answer to the one before it, as Rust sends them. */
    sendsLinesApart = false;
    /** The next update of that page does not find it. */
    losesLogoPage = false;
    private get isBadgeSeen() { return !!this.opacity && !this.hidesItself; }
    log: string[] = [];
    hasFallback = false;
    /** The program does not run: no connection. */
    isDown = false;

    random: () => number = () => 0.5;
    /** Longest way of a command to the engine and back. */
    wayMs = 12;
    /** Longest preparation of a row (path, duration, readiness). */
    prepareMs = 8;
    startMs = 80;
    eventMs = () => 5 + this.random() * 60;
    clipMs = (_rowId: string) => 60_000;
    /** Its clock, against the one of Aether. */
    clockMs = 0;
    /** `onair` of these rows does not reach Aether. */
    lost: string[] = [];
    /** `PLAY 1-20` of this source is refused. */
    refusedLive = '';
    /** How long an input needs to open. `PLAY 1-20` answers after that. */
    liveMs = 0;
    /** `INFO` shows the frame before: a source that has just been taken is not in it. */
    infoLagMs = 20;
    private liveBefore = { live: '', until: 0 };
    /** `QUEUE INFO` gets no answer. */
    losesInfo = () => false;
    /** Without a fallback the last frame of a clip that ended stays up, as in the real engine. */
    holdsLastFrame = false;
    /** From the end of a clip to the first frame of the fallback. The layer is empty meanwhile. */
    fallbackMs = 0;
    /** `LOADBG` of this row is refused. */
    missingRow = '';
    /** A take of this row never shows a frame. The engine gives it up after `stallMs`. */
    stuckRow = '';
    stallMs = 2_000;
    tell: (report: EngineReport) => void = () => {};

    /** When the clip on air ends. */
    endsAt = 0;

    /** The clip on air has shown its last frame. */
    private isOver = false;
    private source: Clip | null = null;
    private awaited: Clip | null = null;
    private seq = 0;
    private wire: Promise<unknown> = Promise.resolve();
    private lastTold = 0;

    get onAir() { return this.foreground?.tag.split(':')[0] ?? ''; }
    /** The source on the live layer has shown its first frame. */
    get isLiveSeen() { return !!this.source?.shown; }
    get queue() { return this.waiting.map((clip) => clip.tag.split(':')[0]).join(); }

    put(tag: string, waiting: string[] = []) {
        this.foreground = this.clip(tag);
        this.waiting = waiting.map((next) => this.clip(next, true));
        this.firstFrame(this.foreground, 'take', false);
    }

    /** Everything it had is gone. */
    crash() {
        Object.assign(this, { isDown: true, foreground: null, waiting: [], picture: '', live: '', page: '', hasLostPage: true, opacity: 1, hidesItself: false, hasLogoPage: false, hidesTag: false, volume: 1, source: null });
    }

    private clip(tag: string, auto = false): Clip {
        return { tag, auto, ms: this.clipMs(tag.split(':')[0]!), lines: [], shown: false };
    }

    report(kind: string, tag: string, reason: string) {
        const at = Math.max(this.lastTold, Date.now() + this.eventMs());
        this.lastTold = at;
        const report = { seq: ++this.seq, kind, tag, frame: this.seq * 10, timeMs: Date.now() + this.clockMs, reason };
        if (kind === 'onair' && this.lost.includes(tag.split(':')[0]!)) return;
        setTimeout(() => this.tell(report), at - Date.now());
    }

    private runLine(line: any, isLive = false) {
        if (line.kind === 'command') this.sound(line.cmd) || this.clear(Number(/^CLEAR 1-(\d+)$/.exec(line.cmd)![1]));
        else if (line.layer === 30) this.hasLogoPage = true;
        else if (line.layer === 32 && line.kind === 'cgAdd' && !(isLive && this.losesLiveBadge())) [this.page, this.hasLostPage] = [line.data.rating, false];
        else if (line.layer === 32 && !this.hasLostPage && !(isLive && this.losesLiveBadge())) this.page = line.data.rating;
    }

    private sound(cmd: string) {
        const volume = /^MIXER 1-10 VOLUME (\d)$/.exec(cmd);
        if (volume) this.volume = Number(volume[1]);
        const opacity = /^MIXER 1-32 OPACITY (\d)$/.exec(cmd);
        if (opacity) this.opacity = Number(opacity[1]);
        const tag = /^CG 1-30 INVOKE 1 "(.*)"$/.exec(cmd);
        if (tag) this.hidesTag = tag[1]!.includes('opacity:0');
        const invoke = /^CG 1-32 INVOKE 1 "(.*)"$/.exec(cmd);
        if (invoke) this.hidesItself = invoke[1]!.includes('opacity:0');
        this.listen();
        return !!volume || !!opacity || !!invoke || !!tag;
    }

    listen() {
        const isSilent = !this.volume && !this.source?.shown && !!this.picture;
        if (this.silentSince) this.longestSilence = Math.max(this.longestSilence, Date.now() - this.silentSince);
        this.silentSince = isSilent ? this.silentSince || Date.now() : 0;
        const isBare = !this.isBadgeSeen && !!this.page && this.page !== 'none' && !this.source?.shown && !!this.picture;
        if (this.bareSince) this.longestBare = Math.max(this.longestBare, Date.now() - this.bareSince);
        this.bareSince = isBare ? this.bareSince || Date.now() : 0;
    }

    /** `CLEAR 1-20`, also of somebody else. */
    dropLive() {
        const gone = this.source;
        [this.live, this.source] = ['', null];
        // The lines of one frame belong together.
        queueMicrotask(() => this.listen());
        if (gone?.shown) setTimeout(() => this.tellLeft(gone.tag), this.eventMs());
    }

    private putLive(text: string) {
        const [source, tag = ''] = text.split(' TAG ');
        this.liveBefore = { live: this.live, until: Date.now() + this.infoLagMs };
        this.live = source!;
        const mine = this.source = this.clip(tag);
        setTimeout(() => {
            if (this.source !== mine) return;
            mine.shown = true;
            mine.lines.forEach((line) => this.runLine(line, true));
        }, this.liveStartMs);
    }

    private clear(layer: number) {
        this.log.push(`(clear ${layer})`);
        if (layer === 20) this.dropLive();
        if (layer === 32) [this.page, this.hidesItself, this.hasLostPage] = ['', false, true];
        if (layer === 30) this.hasLogoPage = this.hidesTag = false;
        if (layer !== 10) return;
        this.awaited = null;
        const gone = this.foreground;
        this.foreground = null;
        this.picture = '';
        this.waiting = [];
        if (gone?.shown) this.report('offair', gone.tag, 'clear');
    }

    private firstFrame(clip: Clip, reason: string, isTold = true) {
        clip.shown = true;
        this.isOver = false;
        this.picture = clip.tag.split(':')[0]!;
        this.log.push(`-- ${clip.tag}`);
        for (const line of clip.lines) this.runLine(line);
        if (isTold) this.report('onair', clip.tag, reason);
        if (clip.tag === 'fallback') return;
        this.endsAt = Date.now() + clip.ms;
        setTimeout(() => this.end(clip), clip.ms);
    }

    private end(clip: Clip) {
        if (this.foreground !== clip) return;
        this.report('ended', clip.tag, 'ended');
        this.isOver = true;
        if (!this.holdsLastFrame || this.hasFallback) {
            this.foreground = null;
            this.picture = '';
        }
        if (this.cut('auto') || !this.hasFallback) return;
        const fallback = this.awaited = this.clip('fallback');
        const come = () => {
            if (this.awaited !== fallback || this.foreground) return;
            this.foreground = fallback;
            this.firstFrame(fallback, 'ended');
        };
        if (this.fallbackMs) setTimeout(come, this.fallbackMs); else come();
    }

    private cut(reason: string): boolean {
        if (!this.waiting[0]?.auto) return false;
        this.foreground = this.waiting.shift()!;
        this.firstFrame(this.foreground, reason);
        return true;
    }

    private take() {
        const clip = this.waiting.shift();
        if (!clip) return;
        this.foreground = clip;
        this.isOver = false;
        if (clip.tag.split(':')[0] === this.stuckRow) {
            setTimeout(() => this.giveUp(clip), this.stallMs);
            return;
        }
        // Replaced before its first frame, it never went on air and its lines do not run.
        setTimeout(() => { if (this.foreground === clip) this.firstFrame(clip, 'take'); }, this.startMs);
    }

    private giveUp(clip: Clip) {
        if (this.foreground !== clip) return;
        this.report('stalled', clip.tag, 'start');
        if (this.cut('stall') || !this.hasFallback) return;
        this.foreground = this.clip('fallback');
        this.firstFrame(this.foreground, 'stall');
    }

    private command(cmd: string, args: any): unknown {
        switch (cmd) {
            case 'caspar_engine_detect':
                return { mode: 'fork', info: null, restarted: false, replayed: [], replayLost: false };
            case 'caspar_fork_probe':
                if (this.losesInfo()) throw new Error('no answer');
                if (args.layer === 20) return { channel: 1, layer: 20, instance: 1, frame: 0, eventSeq: this.seq, foreground: this.source && { tag: this.source.tag, producer: 'ffmpeg', frame: 5, frames: 0, paused: false, starting: !this.source.shown }, waiting: [], fallback: {} };
                return {
                    channel: 1, layer: 10, instance: 1, frame: 0, eventSeq: this.seq,
                    foreground: this.foreground && { tag: this.foreground.tag, producer: 'ffmpeg', frame: 50, frames: 3000, paused: false, starting: !this.foreground.shown },
                    waiting: this.waiting.map(({ tag, auto }) => ({ tag, producer: 'ffmpeg', auto })),
                    fallback: { set: this.hasFallback, tag: 'fallback', active: this.onAir === 'fallback', stall: 0 },
                };
            case 'caspar_fork_queue_clear': {
                this.log.push(`QUEUE CLEAR${args.after ? ` AFTER ${args.after}` : ''}`);
                if (args.expect && args.expect !== this.foreground?.tag) return { code: 409, body: '409' };
                this.waiting = args.after ? this.waiting.slice(0, this.waiting.findIndex((clip) => clip.tag === args.after) + 1) : [];
                return { code: 201, body: '201 QUEUE CLEAR OK' };
            }
            case 'caspar_fork_item': {
                const { verb, item } = args;
                this.log.push(`${verb.toUpperCase()} ${item.tag}`);
                if (item.expect && item.expect !== this.foreground?.tag) return { code: 409, body: '409' };
                if (verb === 'loadbg' && item.tag.split(':')[0] === this.missingRow) return { code: 404, body: '404 LOADBG FAILED' };
                const clip = this.clip(item.tag, !!item.auto);
                if (verb === 'loadbg') this.waiting = [clip, ...this.waiting.slice(1)];
                else this.waiting.push(clip);
                if (!this.foreground || this.isOver || this.foreground.tag === 'fallback') this.cut('auto');
                return { code: 202, body: '202 OK' };
            }
            case 'caspar_fork_onair': {
                // The item nearest to air. One that is on air already runs them at once.
                if (args.layer === 20 && this.refusesLiveLines(args.actions)) throw new Error('no answer');
                const clip = (args.layer === 20 ? [this.source] : [this.foreground, ...this.waiting]).find((item) => item?.tag === args.tag);
                if (clip?.shown) args.actions.forEach((line: any) => this.runLine(line, args.layer === 20));
                else clip?.lines.push(...args.actions);
                return args.actions.map(() => ({ code: clip ? 202 : 404, body: '' }));
            }
            case 'caspar_clear_layer':
                this.clear(args.layer);
                return null;
            case 'caspar_cg_add':
            case 'caspar_cg_update':
                if (cmd === 'caspar_cg_update' && args.layer === 30 && this.losesLogoPage) {
                    this.losesLogoPage = false;
                    throw new Error('Error (code 404)');
                }
                if (args.layer === 32 && cmd === 'caspar_cg_add') this.hasLostPage = false;
                if (args.layer === 32 && this.hasLostPage) throw new Error('Error (code 404)');
                if (args.layer === 32 && !args.data.logo_only) this.page = args.data.rating;
                if (args.layer === 30) this.hasLogoPage = true;
                return null;
            case 'caspar_send_command': {
                const text: string = args.cmd;
                if (text.startsWith('INFO 1-')) {
                    const layer = text.slice(7);
                    if (layer === '30') return this.hasLogoPage
                        ? '201 INFO OK\r\n<foreground><producer>html</producer><path>file://playout/logo.html</path></foreground>\r\n'
                        : '201 INFO OK\r\n<foreground><producer>empty</producer></foreground>\r\n';
                    const live = Date.now() < this.liveBefore.until ? this.liveBefore.live : this.live;
                    const producer = layer === '20' && !live || layer === '10' && !this.foreground || layer === '32' && this.hasLostPage ? 'empty' : 'ffmpeg';
                    return `201 INFO OK\r\n<channel><stage><layer><layer_${layer}><foreground><producer>${producer}</producer></foreground></layer_${layer}></layer></stage></channel>\r\n`;
                }
                if (text.startsWith('INFO')) return '201 INFO OK';
                if (text.startsWith('CG 1-30 INVOKE')) {
                    if (this.refusesTag || !this.hasLogoPage) throw new Error('Error (code 404)');
                    this.sound(text);
                    return '202 OK';
                }
                if (/^(MIXER 1-(10 VOLUME|32 OPACITY)|CG 1-32 INVOKE)/.test(text)) {
                    if (this.refusesSound()) throw new Error('Error (code 501)');
                    this.sound(text);
                    return '202 OK';
                }
                this.log.push(text.split(' TAG ')[0]!);
                if (text === 'PLAY 1-10') this.take();
                else if (text.startsWith('PLAY 1-20 ')) {
                    // The old source stays when the new one is refused. An input opens once.
                    const input = (source: string) => source.split(' FORMAT')[0];
                    const wanted = text.slice(10).split(' TAG ')[0]!;
                    if (wanted === this.refusedLive || (this.live && input(wanted) === input(this.live))) throw new Error('Error (code 404)');
                    this.putLive(text.slice(10));
                } else if (text.startsWith('CLEAR 1-')) this.clear(Number(text.slice(8)));
                return '202 OK';
            }
            default:
                return null;
        }
    }

    /** `invoke` of Tauri. */
    invoke = async (cmd: string, args: any = {}): Promise<unknown> => {
        if (this.sendsLinesApart && cmd === 'caspar_fork_onair' && args.actions.length > 1) {
            const replies: any[] = [];
            for (const action of args.actions) if (!replies.some(({ code }) => code >= 400)) replies.push(...await this.invoke(cmd, { ...args, actions: [action] }) as any[]);
            return replies;
        }
        if (/^caspar_(fork_|cg_|clear_layer|send_command|engine_detect)/.test(cmd)) {
            const there = this.random() * this.wayMs;
            const answer = this.wire.then(async () => {
                await sleep(there + (String(args.cmd).startsWith('PLAY 1-20') ? this.liveMs : 0) + (/^CG 1-30 INVOKE/.test(args.cmd ?? args.actions?.[0]?.cmd) ? this.tagHoldMs : 0));
                if (this.isDown) throw new Error('connection refused');
                return this.command(cmd, args);
            });
            this.wire = answer.catch(() => {});
            const result = await answer;
            if (this.losesProbe && cmd === 'caspar_fork_probe') throw new Error('no answer');
            await sleep(this.random() * this.wayMs + (/^(MIXER 1-32|CG 1-32 INVOKE)/.test(args.cmd) ? this.badgeAnswerMs : 0) + (cmd === 'caspar_fork_probe' ? this.probeAnswerMs : 0));
            return result;
        }
        switch (cmd) {
            case 'caspar_graphics_templates':
                return { split: this.hasSplit, reason: '' };
            case 'verify_playback_ready':
                await sleep(this.random() * this.prepareMs);
                return { ready: true, fileExists: true, hasDbEntry: true, hasSidecar: true, qcPassed: true, mezzanineOk: true, warnings: [], durationMs: 60_000, fpsNum: 25, fpsDen: 1, error: '' };
            case 'prepare_caspar_media_path':
                await sleep(this.random() * this.prepareMs);
                return String(args.path).replace('D:/media/', '');
            case 'read_svg_file':
                await sleep(this.svgReadMs);
                if (this.failsSvg) throw new Error('no file');
                return '<svg></svg>';
            case 'compute_frame_trim':
                return { in_frame: 0, out_frame: 1500, duration_frames: 1500, fps_rational: '25/1' };
            default:
                return null;
        }
    };
}

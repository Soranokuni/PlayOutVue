import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveSound } from '../liveSound';

describe('the sound under a live source', () => {
    let sent: string[] = [];
    let answers: Array<() => Promise<void>> = [];
    let isEmpty = false, isKnown = true, isConnected = true, isAble = true;
    const say = (what: string) => async () => { sent.push(what); await (answers.shift() ?? (async () => {}))(); };
    const make = () => createLiveSound({
        isAble: () => isAble,
        isConnected: () => isConnected,
        cover: (tag) => say(`off with ${tag.split('-')[1]}`)(),
        hideBadge: say('badge off'),
        showBadge: async () => { await say('badge on')(); return 0; },
        isGone: async () => {},
        drawRow: async () => {},
        isRowSeen: async () => true,
        restore: say('on'),
        onLayer: async () => (!isKnown ? 'unknown' : isEmpty ? 'empty' : 'present'),
    });
    const no = async () => { throw new Error('refused'); };
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        [sent, answers, isEmpty, isKnown, isConnected, isAble] = [[], [], false, true, true, true];
    });
    afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

    it('nothing is sent that is not needed', async () => {
        const sound = make();
        sound.back();
        sound.left('live:x-1');
        await pass(5000);
        expect(sent).toEqual([]);
        isAble = false;
        expect(sound.next()).toBeNull();
    });
    it('the way back waits for the answer about the way there, and goes last', async () => {
        const sound = make();
        let answer = () => {};
        answers = [() => new Promise<void>((done) => { answer = done; })];
        sound.follow(sound.next()!, 'row');
        await pass(1);
        sound.back();
        await pass(500);
        expect(sent).toEqual(['off with 1']);
        answer();
        await pass(1);
        expect(sent).toEqual(['off with 1', 'on']);
        expect(sound.isOff()).toBe(false);
    });
    it('what a newer source overtook is not sent any more', async () => {
        const sound = make();
        sound.follow(sound.next()!, 'row');
        sound.back();
        sound.follow(sound.next()!, 'row');
        await pass(10);
        expect(sent.at(-1)).toBe('off with 2');
        expect(sound.isOff()).toBe(true);
    });
    it('refused, and without a connection, it goes on trying', async () => {
        const sound = make();
        sound.follow(sound.next()!, 'row');
        await pass(1);
        answers = [no, no, no];
        sound.back();
        await pass(600);
        isConnected = false;
        await pass(3000);
        const tries = sent.length;
        isConnected = true;
        await pass(1000);
        expect([tries, sent.length, sound.isOff()]).toEqual([4, 5, false]);
        await pass(5000);
        expect(sent).toHaveLength(5);
    });
    it('a source from before says nothing about this one', async () => {
        const sound = make();
        const first = sound.next()!;
        sound.follow(first, 'row');
        await pass(1);
        const second = sound.next()!;
        sound.follow(second, 'row');
        await pass(1);
        sound.left(first);
        await pass(1000);
        expect(sent).toEqual(['off with 1', 'off with 2']);
        sound.left(second);
        await pass(1);
        expect(sent.at(-1)).toBe('on');
    });
    it('a wrong "nothing there" before the first frame: a sure end still brings it back', async () => {
        for (const end of ['back', 'left'] as const) {
            sent = [];
            const sound = make();
            const tag = sound.next()!;
            sound.follow(tag, 'row');
            await pass(1500);
            isEmpty = true;
            await pass(1000);
            isEmpty = false;
            expect([sent.at(-1), sound.isOff()]).toEqual(['on', true]);
            // The next look sees it, and says it again.
            await pass(2000);
            expect(sent.at(-1)).toBe('off with 1');
            sound[end](tag);
            await pass(1);
            expect([sent.at(-1), sound.isOff()]).toEqual(['on', false]);
            const count = sent.length;
            await pass(9000);
            expect(sent).toHaveLength(count);
        }
    });
    it('somebody else found nothing there before the first frame: a sure end still brings it back', async () => {
        const sound = make();
        const tag = sound.next()!;
        sound.follow(tag, 'row');
        await pass(1);
        sound.seenEmpty();
        await pass(1);
        expect([sent, sound.isOff()]).toEqual([['off with 1'], true]);
        isEmpty = true;
        sound.seenEmpty();
        await pass(1);
        expect([sent.at(-1), sound.isOff()]).toEqual(['on', true]);
        const count = sent.length;
        sound.left(tag);
        await pass(1);
        expect([sent.length, sent.at(-1), sound.isOff()]).toEqual([count + 1, 'on', false]);
        sound.seenEmpty();
        await pass(9000);
        expect(sent).toHaveLength(count + 1);
    });
    it('a new source before the way back got its yes: the sound is there until its first frame', async () => {
        const sound = make();
        sound.follow(sound.next()!, 'row');
        await pass(1);
        answers = [no];
        sound.back();
        await pass(1);
        expect(sent).toEqual(['off with 1', 'on']);
        sound.follow(sound.next()!, 'row');
        await pass(1);
        expect(sent).toEqual(['off with 1', 'on', 'on', 'off with 2']);
    });
    it('a way back that a new connection cut short is still sent before the next source goes on without its line', async () => {
        const sound = make();
        sound.follow(sound.next()!, 'row');
        await pass(1);
        answers = [no, no];
        sound.back();
        await pass(1);
        sound.follow(sound.next()!, 'row');
        await pass(1);
        sound.look();
        await pass(5000);
        expect(sent).toEqual(['off with 1', 'on', 'on', 'on', 'off with 2']);
    });
    it('gone, and the look that finds it says so once', async () => {
        const sound = make();
        sound.follow(sound.next()!, 'row');
        isEmpty = true;
        await pass(9000);
        expect(sent).toEqual(['off with 1', 'on']);
    });
    it('a refused source: the end of the one that is still up is heard at once', async () => {
        const sound = make();
        const first = sound.next()!;
        sound.follow(first, 'row');
        await pass(1);
        sound.refused(sound.next()!);
        await pass(300);
        expect(sent).toEqual(['off with 1']);
        sound.left(first);
        await pass(1);
        expect([sent, sound.isOff()]).toEqual([['off with 1', 'on'], false]);
    });
    it('a line about the sound that is refused is sent again while the source is up', async () => {
        const sound = make();
        answers = [no];
        sound.follow(sound.next()!, 'row');
        await pass(1900);
        expect(sent).toEqual(['off with 1']);
        await pass(5000);
        expect(sent).toEqual(['off with 1', 'off with 1']);
    });
    describe('an engine without reports: a layer that does not answer hides no badge', () => {
        beforeEach(() => { isAble = false; });
        it.each(['Aether took it off, and connects again', 'it went by itself'])('%s', async (how) => {
            const sound = make();
            sound.follow(sound.next(), 'button');
            await pass(2000);
            expect(sent).toEqual(['badge off']);
            isEmpty = true;
            if (how.startsWith('Aether')) sound.back();
            await pass(700);
            isKnown = false;
            if (how.startsWith('Aether')) sound.look();
            await pass(5000);
            expect(sent.filter((x) => x === 'badge off')).toHaveLength(1);
            expect(sent).toContain('on');
        });
    });
    it.each([true, false])('the way back of the button is refused, and a live row comes: its badge is seen (with reports: %s)', async (able) => {
        isAble = able;
        const sound = make();
        sound.follow(sound.next(), 'button');
        await pass(2000);
        answers = [no, no];
        void sound.reveal();
        sound.follow(sound.next(), 'row');
        await pass(1000);
        expect([sent.filter((x) => x === 'on').length, sound.isBadgeOff()]).toEqual([3, false]);
    });
    it('the source goes while an older way back is still being answered: it is asked for again', async () => {
        const sound = make();
        const source = sound.next()!;
        sound.follow(source, 'button');
        await pass(1);
        // Not up yet by the look, so it is asked for. Then its first frame comes, and it goes.
        let answer = () => {};
        answers = [() => new Promise<void>((done) => { answer = done; })];
        isEmpty = true;
        await pass(2000);
        expect(sent).toEqual(['off with 1', 'on']);
        sound.left(source);
        answer();
        await pass(1);
        expect([sent, sound.isOff()]).toEqual([['off with 1', 'on', 'on'], false]);
    });
    it('refused for long under a source: one line at a time asks for it', async () => {
        const sound = make();
        sound.follow(sound.next()!, 'row');
        await pass(1);
        answers = Array.from({ length: 500 }, () => no);
        sound.back();
        isEmpty = false;
        sound.look();
        await pass(10_000);
        const before = sent.length;
        await pass(10_000);
        expect(sent.length - before).toBeLessThanOrEqual(41);
    });
    it('an Aether that does not know what is up asks', async () => {
        const sound = make();
        sound.look();
        await pass(5000);
        expect([sent, sound.isOff()]).toEqual([[], true]);
        isEmpty = true;
        sound.left('live:of the one before-3');
        await pass(1);
        expect([sent, sound.isOff()]).toEqual([['on'], false]);
    });
});

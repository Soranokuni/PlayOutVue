import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveSound } from '../liveSound';

describe('the sound under a live source', () => {
    let sent: string[] = [];
    let answers: Array<() => Promise<void>> = [];
    let isEmpty = false, isConnected = true, isAble = true;
    const say = (what: string) => async () => { sent.push(what); await (answers.shift() ?? (async () => {}))(); };
    const make = () => createLiveSound({
        isAble: () => isAble,
        isConnected: () => isConnected,
        mute: (tag) => say(`off with ${tag.split('-')[1]}`)(),
        restore: say('on'),
        isLayerEmpty: async () => isEmpty,
    });
    const no = async () => { throw new Error('refused'); };
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        [sent, answers, isEmpty, isConnected, isAble] = [[], [], false, true, true];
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
        sound.follow(sound.next()!);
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
        sound.follow(sound.next()!);
        sound.back();
        sound.follow(sound.next()!);
        await pass(10);
        expect(sent.at(-1)).toBe('off with 2');
        expect(sound.isOff()).toBe(true);
    });
    it('refused, and without a connection, it goes on trying', async () => {
        const sound = make();
        sound.follow(sound.next()!);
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
        sound.follow(first);
        await pass(1);
        const second = sound.next()!;
        sound.follow(second);
        await pass(1);
        sound.left(first);
        await pass(1000);
        expect(sent).toEqual(['off with 1', 'off with 2']);
        sound.left(second);
        await pass(1);
        expect(sent.at(-1)).toBe('on');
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

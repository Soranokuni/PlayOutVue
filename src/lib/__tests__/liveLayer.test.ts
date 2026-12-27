import { beforeEach, describe, expect, it } from 'vitest';
import { createLiveLayer } from '../liveLayer';

describe('the live layer', () => {
    let isConnected = true;
    let asked: { command: string; answer: () => void; refuse: () => void }[] = [];
    let layer: ReturnType<typeof createLiveLayer<string>>;
    const settle = () => new Promise((resolve) => setTimeout(resolve));
    const answer = async (how: 'answer' | 'refuse' = 'answer') => { asked.shift()![how](); await settle(); };
    const play = (by: 'button' | 'row', item?: string) => layer.play(`PLAY ${item ?? by}`, { by, item }).catch(() => 'failed');

    beforeEach(() => {
        isConnected = true;
        asked = [];
        layer = createLiveLayer<string>((command) => new Promise<void>((resolve, reject) => {
            asked.push({ command, answer: resolve, refuse: () => reject(new Error('404')) });
        }), 'CLEAR', () => isConnected);
    });

    it('a source counts from the moment it is asked for, and is up with the answer', async () => {
        void play('row', 'M');
        expect([layer.last()?.item, layer.source.value]).toEqual(['M', null]);
        await answer();
        expect(layer.source.value?.item).toBe('M');
        void layer.clear();
        expect(layer.source.value?.item).toBe('M');
        await answer();
        expect(layer.last()).toBeNull();
    });

    describe('the way back shows the badge first', () => {
        let isShown = () => {}, isBadgeOff = true;
        beforeEach(() => {
            isBadgeOff = true;
            layer = createLiveLayer<string>((command) => new Promise<void>((resolve, reject) => {
                asked.push({ command, answer: resolve, refuse: () => reject(new Error('404')) });
            }), 'CLEAR', () => isConnected, {
                isBadgeOff: () => isBadgeOff, next: () => null, follow: () => {}, refused: () => {}, back: () => {}, seenEmpty: () => {},
                reveal: () => new Promise<void>((resolve) => { isShown = resolve; }),
            });
        });
        it('and does not take off a source that came meanwhile', async () => {
            void layer.clear();
            void play('button');
            await answer();
            isShown();
            await settle();
            expect(asked).toEqual([]);
            expect(layer.isButtonOn.value).toBe(true);
        });
        it('and waits for nothing when it was not hidden', async () => {
            isBadgeOff = false;
            void layer.clear();
            expect(asked.map((it) => it.command)).toEqual(['CLEAR']);
        });
    });

    it('refused: what was there stays', async () => {
        void play('button');
        void play('row', 'M');
        await answer();
        await answer('refuse');
        expect(layer.last()?.by).toBe('button');
    });

    it('only a refusal gives the clip its sound back: an answer that came broken says nothing', async () => {
        const told: string[] = [];
        const sound = { next: () => 'x', follow: () => told.push('up'), refused: () => told.push('refused'), back: () => told.push('off'), seenEmpty: () => told.push('seen empty') };
        const answers = ['Error (code 404)', "The answer of CasparCG to 'PLAY 1-20' has no status code", ''];
        const it = createLiveLayer<string>(async () => { const text = answers.shift(); if (text) throw new Error(text); }, 'CLEAR', () => true, sound);
        await it.play('PLAY', { by: 'button' }).catch(() => {});
        await it.play('PLAY', { by: 'button' }).catch(() => {});
        await it.play('PLAY', { by: 'button' });
        expect(told).toEqual(['refused', 'up', 'up']);
        expect(it.isJustPlayed()).toBe(true);
        it.isSeenEmpty(it.nextTurn());
        it.isCleared(it.nextTurn());
        expect(told.slice(3)).toEqual(['seen empty', 'off']);
    });

    it('no answer: it may be up', async () => {
        void play('row', 'M');
        isConnected = false;
        await answer('refuse');
        expect(layer.last()?.item).toBe('M');
    });

    it('the answer to an older CLEAR does not hide a source that was asked for after it', async () => {
        void layer.clear();
        void play('row', 'M');
        await answer();
        expect(layer.last()?.item).toBe('M');
    });

    it('the first frame of a clip that is reported late does not take off what was asked for after it', async () => {
        void play('row', 'M');
        await answer();
        const take = layer.nextTurn();
        void play('button');
        await answer();
        expect(layer.isCleared(take)).toBe(false);
        expect(layer.last()?.by).toBe('button');
        expect(layer.isCleared(layer.nextTurn())).toBe(true);
        expect(layer.last()).toBeNull();
    });

    it('two answers that change places: the later turn counts', async () => {
        void play('button');
        void layer.clear();
        asked.pop()!.answer();
        await settle();
        await answer();
        expect(layer.last()).toBeNull();
    });

    it('a CLEAR that fails leaves the source known', async () => {
        void play('row', 'M');
        await answer();
        void layer.clear().catch(() => {});
        await answer('refuse');
        expect(layer.last()?.item).toBe('M');
    });

    for (const isUp of [true, false]) it(`the button goes dark at once, ${isUp ? 'over its source' : 'while its source opens'}`, async () => {
        void play('button');
        expect(layer.isButtonOn.value).toBe(true);
        if (isUp) await answer();
        expect(layer.isButtonOn.value).toBe(true);
        layer.releaseButton();
        expect(layer.isButtonOn.value).toBe(false);
        if (!isUp) await answer();
        expect([layer.isButtonOn.value, layer.source.value?.by]).toEqual([false, 'row']);
    });
});

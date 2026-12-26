import { computed, shallowReactive, shallowRef } from 'vue';
import type { LiveSound } from './liveSound';

/** What plays on the live layer. A row that an Aether before this one took has no `item`. */
export interface LiveSource<Row> { by: 'button' | 'row'; item?: Row }

/**
 * What is on the live layer. Each change has the number of its turn at the engine. Its answer says
 * what is there from then on, whoever asked, unless a later turn was answered before it.
 */
export function createLiveLayer<Row>(send: (command: string) => Promise<unknown>, clearCommand: string, isConnected: () => boolean, sound?: Pick<LiveSound, 'next' | 'follow' | 'refused' | 'back'>) {
    /** By the last answer: it is up, or may be. */
    const source = shallowRef<LiveSource<Row> | null>(null);
    /** Asked for, not answered yet: what was there before is still seen. */
    const opening = shallowRef<LiveSource<Row> | null>(null);
    let turns = 0, answered = 0, lastPlay = 0;
    const settle = (turn: number, now: LiveSource<Row> | null) => {
        if (turn < answered) return false;
        [answered, source.value] = [turn, now];
        // A source that was asked for after it says itself what becomes of the sound.
        if (!now && turn > lastPlay) sound?.back();
        return true;
    };
    return {
        source,
        /** What a take that comes now has to clear. */
        last: () => opening.value ?? source.value,
        /** The button is lit while its source is up, or opens. */
        isButtonOn: computed(() => (opening.value ?? source.value)?.by === 'button'),
        /** The button goes dark at once. Its source is there until the engine says that it is not. */
        releaseButton() {
            for (const it of [opening.value, source.value]) if (it) it.by = 'row';
        },
        /** For what clears it on another way: STOP, the first frame of a take, a new engine. `false`: a later turn was answered. */
        nextTurn: () => ++turns,
        isCleared: (turn: number) => settle(turn, null),
        async clear() {
            const turn = ++turns;
            await send(clearCommand);
            settle(turn, null);
        },
        async play(command: string, asked: LiveSource<Row>) {
            const turn = lastPlay = ++turns;
            const tag = sound?.next();
            const next = opening.value = shallowReactive(asked);
            try {
                await send(tag ? `${command} TAG ${tag}` : command);
                if (settle(turn, next) && tag) sound?.follow(tag);
            } catch (error) {
                // Refused: what was there stays. Without an answer it may be up.
                const isAnswered = isConnected();
                if (!isAnswered) settle(turn, next);
                if (tag) isAnswered ? sound?.refused(tag) : sound?.follow(tag);
                throw error;
            } finally {
                if (opening.value === next) opening.value = null;
            }
        },
    };
}

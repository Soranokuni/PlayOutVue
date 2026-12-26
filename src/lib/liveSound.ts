const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** From one try to the next, when the engine did not say yes. */
const AGAIN_MS = 250;
/** Its report can be lost: how often it is asked whether the source is still there. */
const LOOK_MS = 2_000;

/**
 * The sound of the clip under a live source. It goes with the first frame of the source, which only
 * the engine knows, and is back as soon as nothing is on the live layer. The volume belongs to the
 * layer of the clip: whatever plays there next has it too. So it is asked for until the engine says yes.
 */
export function createLiveSound(engine: {
    /** Only our engine can tie the sound to the first frame. */
    isAble: () => boolean;
    isConnected: () => boolean;
    /** With the first frame of the source with this tag. An engine that does not have it any more does nothing. */
    mute: (tag: string) => Promise<unknown>;
    restore: () => Promise<unknown>;
    isLayerEmpty: () => Promise<boolean>;
}) {
    const started = Date.now().toString(36);
    let sources = 0, turn = 0;
    /** It may be off. */
    let isOff = false;
    let tag: string | null = null;
    let last: Promise<unknown> = Promise.resolve();
    /** One after the other, and not at all if something newer came meanwhile. */
    const inOrder = (mine: number, send: () => Promise<unknown>) => {
        const done = last.then(() => mine === turn ? send() : null);
        last = done.catch(() => {});
        return done;
    };
    const back = async () => {
        const mine = ++turn;
        while (isOff && mine === turn) {
            try {
                if (engine.isConnected()) {
                    await inOrder(mine, engine.restore);
                    if (mine === turn) isOff = false;
                    return;
                }
            } catch (error) {
                console.warn('[CasparCG] The sound under the live source is not back yet', error);
            }
            await wait(AGAIN_MS);
        }
    };
    const watch = async (mine: number, isFirstAtOnce: boolean) => {
        for (let at = 0; mine === turn; at += 1) {
            if (at || !isFirstAtOnce) await wait(LOOK_MS);
            if (mine !== turn) return;
            if (engine.isConnected() && await engine.isLayerEmpty() && mine === turn) return back();
        }
    };
    /** Not known whether a source is up: asks, and goes on asking. */
    const look = () => {
        isOff = true;
        void watch(++turn, true);
    };
    return {
        isOff: () => isOff,
        /** The tag of a source that is asked for now. */
        next: () => engine.isAble() ? tag = `live:${started}-${++sources}` : null,
        /** The engine took the source. Until its first frame the clip is seen and heard. */
        follow(source: string) {
            tag = source;
            isOff = true;
            const mine = ++turn;
            inOrder(mine, () => engine.mute(source)).catch((error) => console.warn('[CasparCG] The clip under the live source keeps its sound', error));
            void watch(mine, false);
        },
        /** Nothing is on the live layer. */
        back: () => void back(),
        look,
        /** The engine says that a source is off. It can be one from before the last. */
        left(source: string) {
            if (!isOff) return;
            if (source === tag) void back();
            else if (!tag) look();
        },
    };
}
export type LiveSound = ReturnType<typeof createLiveSound>;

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
    /** It is off, or may go off with a first frame that is still to come. */
    let isOff = false;
    /** The engine took a source, and no sure end of that is known. */
    let isUp = false;
    /** It was asked for again, and the engine has not said yes. */
    let isOwed = false;
    /** The source that is up, and whether the engine has its line about the sound. */
    let tag: string | null = null, isTold = false;
    /** The last one that was asked for. */
    let asked: string | null = null;
    let last: Promise<unknown> = Promise.resolve();
    /** One after the other, and not at all if something newer came meanwhile. */
    const inOrder = (mine: number, send: () => Promise<unknown>) => {
        const done = last.then(() => mine === turn ? send() : null);
        last = done.catch(() => {});
        return done;
    };
    const restore = async (mine: number) => {
        isOwed = true;
        while (mine === turn) {
            try {
                if (engine.isConnected()) return await inOrder(mine, () => engine.restore().then(() => { isOwed = false; }));
            } catch (error) {
                console.warn('[CasparCG] The sound under the live source is not back yet', error);
            }
            await wait(AGAIN_MS);
        }
    };
    /** A sure end of the source. */
    const back = async () => {
        const mine = ++turn;
        isUp = false;
        if (!isOff) return;
        await restore(mine);
        if (mine === turn) isOff = false;
    };
    const mute = async (mine: number, source: string) => {
        isTold = true;
        await inOrder(mine, () => engine.mute(source)).catch((error) => {
            // The next look asks again.
            if (tag === source) isTold = false;
            console.warn('[CasparCG] The clip under the live source keeps its sound', error);
        });
    };
    const watch = async (mine: number, isFirstAtOnce: boolean) => {
        let isBack = false;
        for (let at = 0; mine === turn; at += 1) {
            if (at || !isFirstAtOnce) await wait(LOOK_MS);
            if (mine !== turn) return;
            if (!engine.isConnected()) continue;
            const isEmpty = await engine.isLayerEmpty();
            if (mine !== turn) return;
            if (!isEmpty) {
                isBack = false;
                if (tag && !isTold && !isOwed) void mute(mine, tag);
            } else if (!isUp) return void back();
            else if (!isBack) {
                // The answer can be wrong, and the first frame still to come: a sure end sends it again.
                await restore(mine);
                [isBack, isTold] = [true, false];
            }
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
        next: () => engine.isAble() ? asked = `live:${started}-${++sources}` : null,
        /** The engine took the source, or may have. Until its first frame the clip is seen and heard. */
        follow(source: string) {
            [asked, tag, isTold] = [source, source, false];
            isOff = isUp = true;
            const mine = ++turn;
            void (isOwed ? restore(mine) : Promise.resolve()).then(() => mine === turn ? mute(mine, source) : null);
            void watch(mine, false);
        },
        /** The engine did not take the source: the one before it can still be up. */
        refused(source: string) {
            if (asked === source) asked = tag;
            look();
        },
        /** Nothing is on the live layer. */
        back: () => void back(),
        /** Somebody asked, and nothing was there. A source that has just been taken is not in that answer yet. */
        seenEmpty: () => isUp ? look() : void back(),
        look,
        /** The engine says that a source is off. It can be one from before the last. */
        left(source: string) {
            if (!isOff) return;
            if (source === asked) void back();
            else if (!asked) look();
        },
    };
}
export type LiveSound = ReturnType<typeof createLiveSound>;

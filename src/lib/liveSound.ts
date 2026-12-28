const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** From one try to the next, when the engine did not say yes. */
const AGAIN_MS = 250;
/** Its report can be lost: how often it is asked whether the source is still there. */
const LOOK_MS = 2_000;
/** Another engine than ours sends no report. */
const LOOK_WITHOUT_REPORT_MS = 500;
/** That engine does not say either when the source has its first frame. */
const FIRST_FRAME_MS = 1_000;
/** The way back does not wait longer than this for the badge. */
const REVEAL_MS = 400;

/**
 * What the clip under a live source does not show: its sound, and under the source of the button its
 * badge and warning too. They go with the first frame of the source, which only our engine knows, and
 * are back as soon as nothing is on the live layer. Both belong to a layer, not to the clip: whatever
 * plays there next has them too. So they are asked for until the engine says yes.
 */
export function createLiveSound(engine: {
    /** Only our engine can tie them to the first frame. */
    isAble: () => boolean;
    isConnected: () => boolean;
    /** With the first frame of the source with this tag. An engine that does not have it any more does nothing. */
    cover: (tag: string, by: 'button' | 'row') => Promise<unknown>;
    /** The badge of a row, with the first frame of its source with this tag. */
    drawRow: (tag: string) => Promise<unknown>;
    /** Whether the source of a row has had its first frame. Then what went with it is made sure of. */
    isRowSeen: (tag: string) => Promise<boolean>;
    /** The badge alone, and now. */
    hideBadge: () => Promise<unknown>;
    /** Answers how long after it the badge is seen, in milliseconds. */
    showBadge: () => Promise<number>;
    /** The source has gone: what is under it is seen from now on. */
    isGone: (isStill: () => boolean) => Promise<unknown>;
    restore: () => Promise<unknown>;
    onLayer: () => Promise<'empty' | 'present' | 'unknown'>;
}) {
    const started = Date.now().toString(36);
    let sources = 0, turn = 0;
    /** The sound or the badge is off, or may go off with a first frame that is still to come. */
    let isOff = false;
    let isBadgeOff = false;
    /** The engine took a source, and no sure end of that is known. */
    let isUp = false;
    /** It was asked for again, and the engine has not said yes. */
    let isOwed = false;
    /** How many ways back were asked for. */
    let debts = 0;
    /** The source that is up, and whether the engine knows what goes with its first frame. */
    let tag: string | null = null, by: 'button' | 'row' | null = null, since = 0, isTold = false, isSeen = false;
    /** The last one that was asked for. */
    let asked: string | null = null;
    let last: Promise<unknown> = Promise.resolve();
    /** One after the other, and not at all if something newer came meanwhile. */
    const inOrder = <T>(mine: number, send: () => Promise<T>) => {
        const done = last.then(() => mine === turn ? send() : null);
        last = done.catch(() => {});
        return done;
    };
    const restore = (mine: number) => {
        isOwed = true;
        debts += 1;
        return pay(mine);
    };
    let paying: { turn: number; done: Promise<void> } | null = null;
    /** Until it is said yes to, once, however many wait for it. */
    const pay = (mine: number) => {
        if (!isOwed || mine !== turn) return Promise.resolve();
        if (paying?.turn !== mine) paying = { turn: mine, done: goOnPaying(mine) };
        return paying.done;
    };
    const goOnPaying = async (mine: number) => {
        while (mine === turn && isOwed) {
            try {
                if (engine.isConnected()) await inOrder(mine, async () => {
                    const debt = debts;
                    if (isOwed) await engine.restore();
                    // Its yes says nothing about a source that had its first frame, and went, meanwhile.
                    if (debt === debts) isOwed = false;
                });
            } catch (error) {
                console.warn('[CasparCG] The clip under the live source does not have its sound and badge back yet', error);
            }
            if (isOwed) await wait(AGAIN_MS);
        }
        if (paying?.turn === mine) paying = null;
    };
    /** A sure end of the source. */
    const back = async () => {
        const mine = ++turn;
        isUp = false;
        tag = by = null;
        if (!isOff) return;
        // At once: a source that comes next can hold the engine while it opens.
        const isBack = restore(mine);
        void engine.isGone(() => mine === turn).catch(() => {});
        await isBack;
        if (mine === turn) isOff = isBadgeOff = false;
    };
    const cover = async (mine: number) => {
        const [source, who] = [tag, by];
        isTold = true;
        if (who === 'button') isBadgeOff = true;
        await inOrder(mine, () => source ? engine.cover(source, who!) : engine.hideBadge()).catch((error) => {
            // The next look asks again.
            if (tag === source) isTold = false;
            console.warn('[CasparCG] The clip under the live source keeps its sound or badge', error);
        });
    };
    /** Without a line for the first frame the badge goes by the clock, if a source is there for sure. */
    const isDue = (isPresent: boolean) => !!tag || (isPresent && by === 'button' && Date.now() - since >= FIRST_FRAME_MS);
    const watch = async (mine: number, isFirstAtOnce: boolean) => {
        let isBack = false;
        for (let at = 0; mine === turn; at += 1) {
            if (at || !isFirstAtOnce) await wait(engine.isAble() ? LOOK_MS : LOOK_WITHOUT_REPORT_MS);
            if (mine !== turn) return;
            if (!engine.isConnected()) continue;
            const seen = await engine.onLayer();
            if (mine !== turn) return;
            if (seen !== 'empty') {
                isBack = false;
                if (tag && by === 'row' && !isSeen) void engine.isRowSeen(tag).then((isNow) => { if (mine === turn) isSeen = isNow; }, () => {});
                if (isOwed) void pay(mine);
                else if (!isTold && isDue(seen === 'present')) void cover(mine);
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
        isOff = isBadgeOff = true;
        void watch(++turn, true);
    };
    return {
        isOff: () => isOff,
        isBadgeOff: () => isBadgeOff,
        /** Of the source that is up, or opens. */
        tag: () => tag,
        /** Of the source of a row whose first frame nobody has seen yet: what is drawn for the row goes with it. */
        opening: () => by === 'row' && !isSeen ? tag : null,
        /** The tag of a source that is asked for now. */
        next: () => engine.isAble() ? asked = `live:${started}-${++sources}` : null,
        /** The engine took the source, or may have. Until its first frame the clip is seen and heard. */
        follow(source: string | null, who: 'button' | 'row') {
            [asked, tag, by, since, isTold, isSeen] = [source, source, who, Date.now(), false, false];
            // Another engine leaves the sound, and a row has its own badge.
            if (!source && who === 'row' && !isBadgeOff) return void (turn += 1);
            isOff = isUp = true;
            const mine = ++turn;
            // Whatever becomes of the sound: a row on air has its badge.
            if (source && who === 'row') void engine.drawRow(source);
            // Refused, or not asked yet, on the way back of the button before it: a row has a badge of its own.
            if (who === 'row' && isBadgeOff) isOwed = true;
            void pay(mine).then(() => {
                if (mine !== turn) return;
                if (who === 'row') isBadgeOff = false;
                if (source) void cover(mine);
            });
            void watch(mine, false);
        },
        /** The source goes off with the next command. The badge is there before the picture under it. */
        async reveal() {
            const mine = ++turn;
            // If it stays after all, the next look hides the badge again.
            isTold = false;
            void watch(mine, false);
            const isSeen = inOrder(mine, engine.showBadge).then((late) => late ? wait(late) : null, () => {});
            await Promise.race([isSeen, wait(REVEAL_MS)]);
        },
        /** The engine did not take the source: the one before it can still be up. */
        refused(source: string | null) {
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

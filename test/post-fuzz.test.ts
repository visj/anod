import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Channel, Defect, Post, RootContext, Task } from "#anod";

/** A write: a value, or an updater. Every value is a string. */
type Write = string | ((v: string) => string);
/** A post of the run, and how far it got. */
interface PostRec { seq: number; target: number; state: "open" | "ok" | "failed" | "thrown"; sent: boolean; entered: boolean; settle: ((ok: boolean) => void) | null }
/** A write in a node's log: a post's own writes go in its place. */
interface Entry { post: PostRec | null; write: Write }
/** The truth of a node: its first value, the writes since, and its error. */
interface Truth { base: string; entries: Entry[]; error: unknown }
/** What a post writes: [node, write, via the root's c]. */
type Planned = [number, Write, boolean][];
/** What a reader records of an error. */
type Mark = { error: unknown };

/* Fuzz: posts and plain writes on a few channels, settled in any order. */
/* -------------------------------------------------------------------- */

/**
 * Each run has a few channels, a task made from a fn that no post
 * targets, and a stream of steps: start a post, answer or fail a request
 * that was sent, write a channel or the task plainly, with a value or an
 * updater. A post names one channel. Its fn writes that channel
 * zero to two times, with values or updaters, and may write other
 * channels or the task, through its context (a plain write, as it names
 * another node) or through the root's context (a plain write, whatever node).
 * It may write again when its request is answered, to its channel or to
 * another, and it may then throw, make another request, or return a
 * promise that the test answers later. Posts come in six forms: a
 * request whose answer runs a callback step; a request as a function
 * whose answer runs a callback step, both sent in turn; a fn that returns
 * a promise already sent, in no order, whose .then may write the channel
 * from outside the post; a promise already sent whose answer runs a
 * callback step, taken in the post's turn; a request whose step returns
 * a promise answered later; and a post that does not wait at all. Some
 * post fns throw before they return: the caller gets the error, the
 * post never was on its channel, and its plain writes land all the same. Every value is a string, and every write adds a token
 * no other write has, so a write that is lost, doubled or out of place
 * shows.
 *
 * The truth, per channel: its first value with every write made to it
 * since folded over it, in order, without the writes of posts that
 * failed. A post takes its place in the log before its fn runs, and
 * every write it makes to its channel in its fn or a step lands in that
 * place, under what others wrote since. Any other write, a plain one or
 * a post's write to anything but its channel, joins the end of the log;
 * the task holds its plain writes alone, whatever the posts that made
 * them did.
 * A channel is loading while a post to it is unsettled. A post that
 * fails puts its channel in the error state, with its error; any write
 * that lands on the channel after that ends it, and nothing else does: a
 * post starting, or one settling, keeps it. A channel in the error state
 * still gives its value on every read, c.get() and c.peek(): the truth
 * with the failed posts' writes taken out. Its error is read with
 * c.error().
 *
 * Checked after every step: each channel shows the truth (its value on
 * c.peek(), and its error on the global and the root's c.error()), its
 * error and loading states, each watching effect last saw the truth, and
 * no reader's c.get() threw, a request is only sent once no
 * older unsettled post to its channel is left, a failure reaches no
 * recover handler and no flush, and in the end every post has settled
 * and no channel is loading.
 */
function mulberry32(a: number) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Lets promise reactions run: an async post takes a few hops per step. */
async function micro() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
    }
}

/** What a reader records of a channel: its value, or its error. */
function errMark(error: unknown): Mark {
    return { error };
}

function same(got: unknown, want: unknown) {
    if (want !== null && typeof want === "object") {
        return got !== null && typeof got === "object" && (got as Mark).error === (want as Mark).error;
    }
    return got === want;
}

function show(v: unknown) {
    if (v !== null && typeof v === "object") {
        const e = (v as Mark).error as Error | null;
        return "error(" + (e && e.message) + ")";
    }
    return String(v);
}

async function runPosts(seed: number, steps: number) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    let fresh = 0;
    const token = () => "#" + (fresh++);
    const failures: string[] = [];
    const fail = (step: number, msg: string) => failures.push(`seed ${seed} step ${step}: ${msg}`);

    const NT = 1 + ri(3);
    /** The channels, and last a task made from a fn, which posts never
     *  target: a post's write to it is a plain one, kept if the post fails. */
    const NN = NT + 1;
    /** The truth, per node: its first value, the writes since, and the error it holds. */
    const truth: Truth[] = [];
    const chans: (Channel<string> | Task<string>)[] = [];
    const seen: (string | Mark | null)[] = [];
    const seenErr: unknown[] = [];
    const seenLoading: (boolean | null)[] = [];
    let seenAll: string | null = null;
    const errors: unknown[] = [];
    for (let i = 0; i < NT; i++) {
        truth.push({ base: "t" + i, entries: [], error: null });
        chans.push(c.channel("t" + i));
    }
    truth.push({ base: "k", entries: [], error: null });
    /** Code of the root's tree that runs later, as a listener in its fn
     *  would: it posts, and a post it made writes plain through it. */
    let rootPost!: (target: Channel<string>, fn: (cx: Post) => void | PromiseLike<unknown>) => void;
    let rootSet!: (target: Channel<string>, w: Write) => void;
    const r = c.root((cx) => {
        rootPost = (target, fn) => cx.post(target, fn);
        rootSet = (target, w) => cx.set(target, w);
        cx.recover((err) => { errors.push(err); });
        chans.push(cx.task(() => "k"));
        for (let i = 0; i < NN; i++) {
            seen.push(null);
            seenErr.push(null);
            seenLoading.push(null);
            /** Reads with c.get(), which gives a failed channel's value and never throws. */
            cx.effect((c) => {
                try {
                    seen[i] = c.get(chans[i]);
                } catch (e) {
                    seen[i] = errMark(e.error);
                }
            });
            /** Reads with c.error() and c.loading(), which never throw. */
            cx.effect((c) => {
                const e = c.error(chans[i]);
                seenErr[i] = e === null ? null : e.error;
                seenLoading[i] = c.loading(chans[i]);
            });
        }
        /** One reader of every channel at once: it must never be left on a
         *  mix. A throw is recorded, and never matches the truth. */
        cx.effect((c) => {
            const parts: string[] = [];
            for (let i = 0; i < NN; i++) {
                try {
                    parts.push(c.get(chans[i]));
                } catch (e) {
                    parts.push(show(errMark(e.error)));
                }
            }
            seenAll = parts.join("|");
        });
    });

    const apply = (write: Write, value: string) => (typeof write === "function" ? write(value) : write);
    const value = (i: number) => {
        let v = truth[i].base;
        const entries = truth[i].entries;
        for (let k = 0; k < entries.length; k++) {
            const post = entries[k].post;
            if (post === null || post.state !== "failed") {
                v = apply(entries[k].write, v);
            }
        }
        return v;
    };
    /** What every read shows: the value, whether or not the channel holds an error. */
    const shown = (i: number) => value(i);
    const errorOf = (defect: Defect | null) => (defect === null ? null : defect.error);
    const loading = (i: number) => truth[i].entries.some((e) => e.post !== null && e.post.state === "open");
    /** A post's write to its channel goes in its place, any other at the end. A write ends the error. */
    const enter = (i: number, post: PostRec | null, write: Write, lands = true) => {
        const entries = truth[i].entries;
        let at = entries.length;
        if (post !== null) {
            for (let k = entries.length - 1; k >= 0; k--) {
                if (entries[k].post === post) {
                    at = k + 1;
                    break;
                }
            }
        }
        entries.splice(at, 0, { post, write });
        if (lands) {
            truth[i].error = null;
        }
    };
    const identity = (v: string) => v;
    const makeWrite = (): Write => {
        const tok = token();
        return rnd() < 0.6 ? (v: string) => v + tok : "v" + tok;
    };

    const posts: PostRec[] = [];
    let stepNow = 0;
    const checkTurn = (post: PostRec) => {
        for (let k = 0; k < posts.length; k++) {
            const other = posts[k];
            if (other.seq < post.seq && other.target === post.target && other.entered && other.state === "open") {
                fail(stepNow, `post ${post.seq} sent before post ${other.seq} to channel ${post.target} settled`);
            }
        }
    };
    const failPost = (post: PostRec, error: unknown) => {
        post.state = "failed";
        truth[post.target].error = error;
    };

    const startPost = () => {
        const target = ri(NT);
        const post: PostRec = { seq: posts.length, target, state: "open", sent: false, entered: false, settle: null };
        /** Posts target channels: the task is last, past them. */
        const channel = chans[target] as Channel<string>;
        posts.push(post);
        const form = ri(6);
        /** What its fn writes: [channel, write, via the root's c]. */
        const first: Planned = [];
        for (let k = 0, n = ri(3); k < n; k++) {
            first.push([target, makeWrite(), false]);
        }
        /** Posted by the root, or by the global c: only the root's c can
         *  write plain from the fn, as the global c throws in it. */
        const byRoot = rnd() < 0.5;
        if (rnd() < 0.3) {
            first.splice(ri(first.length + 1), 0, [ri(NN), makeWrite(), byRoot && rnd() < 0.5]);
        }
        /** What it writes when its request is answered, if anything. */
        const answer: Planned = [];
        if (rnd() < 0.6) {
            answer.push([target, makeWrite(), false]);
        }
        if (rnd() < 0.2) {
            answer.push([ri(NN), makeWrite(), false]);
        }
        /** A step that throws after its writes fails the post. */
        const stepThrows = rnd() < 0.12;
        /** A step that makes another request: the post's next step. */
        let again = rnd() < 0.25 ? 1 + ri(2) : 0;
        /** A fn that throws before it returns: the post never was. */
        const fnThrows = rnd() < 0.08;
        const writeAll = (cx: Post, list: Planned) => {
            for (let k = 0; k < list.length; k++) {
                const [i, w, viaRoot] = list[k];
                if (viaRoot) {
                    /** Not the post's context, so a plain write, even to its channel. */
                    rootSet(chans[i] as Channel<string>, w);
                } else {
                    cx.set(chans[i], w);
                }
                const own = !viaRoot && i === target;
                /** A throwing fn's writes to its channel never land: they end no error. */
                enter(i, own ? post : null, w, !(own && fnThrows));
            }
        };
        const openPlace = () => {
            /** Its place in the log: taken as its fn starts, dropped if the fn throws. */
            truth[target].entries.push({ post, write: identity });
            post.entered = true;
        };
        const thrown = new Error("thrown " + post.seq);
        const body = <R>(cx: Post, inner: (cx: Post) => R): R => {
            openPlace();
            const result = inner(cx);
            if (fnThrows) {
                throw thrown;
            }
            return result;
        };
        /** A step: writes the answer, then throws, asks again, or ends. */
        const step = (cx: Post) => () => {
            writeAll(cx, answer);
            if (stepThrows) {
                const e = new Error("step " + post.seq);
                failPost(post, e);
                throw e;
            }
            if (again > 0) {
                again--;
                cx.suspend(request, step(cx));
                return;
            }
            post.state = "ok";
        };
        /** A request in the setup form, sent in turn. */
        const request = (resolve: () => void, reject: (error: unknown) => void) => {
            post.sent = true;
            checkTurn(post);
            post.settle = (ok) => {
                if (ok) {
                    resolve();
                } else {
                    const e = new Error("failed " + post.seq);
                    failPost(post, e);
                    reject(e);
                }
            };
        };
        const start = (fn: (cx: Post) => void | PromiseLike<unknown>) => {
            try {
                if (byRoot) {
                    rootPost(channel, fn);
                } else {
                    c.post(channel, fn);
                }
            } catch (e) {
                if (!fnThrows || (e !== thrown && (e === null || e.error !== thrown))) {
                    fail(stepNow, `post ${post.seq} threw ${e && (e.message || (e.error && e.error.message))}`);
                }
            }
            if (fnThrows) {
                /** It writes nothing to its channel, takes no place there, and
                 *  sends nothing. Its plain writes land, as before a throw in
                 *  any run. */
                post.state = "thrown";
                post.entered = false;
                truth[target].entries = truth[target].entries.filter((e) => e.post !== post);
            }
        };
        /** A request that must never be sent: the fn throws after making it. */
        const never = () => {
            fail(stepNow, `post ${post.seq} sent a request though its fn threw`);
        };
        if (fnThrows) {
            start((cx) => body(cx, () => {
                writeAll(cx, first);
                if (rnd() < 0.5) {
                    cx.suspend(never, () => {});
                }
            }));
            return;
        }
        if (form === 0) {
            start((cx) => body(cx, () => {
                writeAll(cx, first);
                cx.suspend(request, step(cx));
            }));
        } else if (form === 4) {
            /** The step returns a promise: the post ends when that settles. */
            start((cx) => body(cx, () => {
                writeAll(cx, first);
                cx.suspend(request, () => {
                    writeAll(cx, answer);
                    return new Promise<void>((resolve, reject) => {
                        post.settle = (ok) => {
                            if (ok) {
                                post.state = "ok";
                                resolve();
                            } else {
                                const e = new Error("late " + post.seq);
                                failPost(post, e);
                                reject(e);
                            }
                        };
                    });
                });
            }));
        } else if (form === 5) {
            /** A post that does not wait: it settles in the tick it starts in. */
            start((cx) => body(cx, () => {
                writeAll(cx, first);
                post.state = "ok";
            }));
        } else {
            const ordered = form === 1;
            /** A promise already sent fails when its answer is taken: in
             *  the post's turn for a step, at once for a returned one. */
            const early = form !== 3;
            const make = () => new Promise<void>((resolve, reject) => {
                post.sent = true;
                if (ordered) {
                    checkTurn(post);
                }
                post.settle = (ok) => {
                    if (ok) {
                        resolve();
                    } else {
                        const e = new Error("failed " + post.seq);
                        if (early) {
                            failPost(post, e);
                        }
                        reject(e);
                    }
                };
            });
            if (form === 2) {
                /** The fn returns the promise, already sent, in no order. Its
                 *  reaction is no step of the post: a write to the channel
                 *  there is a plain one. */
                const late = rnd() < 0.4 ? makeWrite() : null;
                start((cx) => body(cx, () => {
                    writeAll(cx, first);
                    return make().then(() => {
                        if (late !== null) {
                            cx.set(channel, late);
                            enter(target, null, late);
                        }
                        post.state = "ok";
                    });
                }));
            } else {
                start((cx) => body(cx, () => {
                    writeAll(cx, first);
                    const onError = (e: Defect) => {
                        failPost(post, e.error);
                        throw e.error;
                    };
                    if (ordered) {
                        cx.suspend(make, step(cx), onError);
                    } else {
                        cx.suspend(make(), step(cx), onError);
                    }
                }));
            }
        }
    };

    const settleOne = (ok: boolean) => {
        const ready = posts.filter((p) => p.state === "open" && p.sent && p.settle !== null);
        if (ready.length === 0) {
            return false;
        }
        const post = ready[ri(ready.length)];
        const settle = post.settle!;
        post.settle = null;
        try {
            settle(ok);
        } catch (e) {
            fail(stepNow, `settling post ${post.seq} threw ${e && (e.message || (e.error && e.error.message))}`);
        }
        return true;
    };

    const check = (step: number) => {
        const all: string[] = [];
        for (let i = 0; i < NN; i++) {
            const want = shown(i);
            all.push(show(want));
            const got = c.peek(chans[i]);
            if (!same(got, want)) {
                fail(step, `channel ${i} is ${show(got)}, want ${show(want)}`);
            }
            if (!same(seen[i], want)) {
                fail(step, `channel ${i}'s reader saw ${show(seen[i])}, want ${show(want)}`);
            }
            /** The global c reads the error without subscribing. */
            const globalErr = errorOf(c.error(chans[i]));
            if (globalErr !== truth[i].error) {
                fail(step, `channel ${i}'s global c.error() is ${show(errMark(globalErr))}, want ${show(errMark(truth[i].error))}`);
            }
            if (c.loading(chans[i]) !== loading(i)) {
                fail(step, `channel ${i}'s global c.loading() is ${c.loading(chans[i])}, want ${loading(i)}`);
            }
            if (seenErr[i] !== truth[i].error) {
                fail(step, `channel ${i}'s error reader saw ${show(errMark(seenErr[i]))}, want ${show(errMark(truth[i].error))}`);
            }
            if (chans[i].is(Status.Error) !== (truth[i].error !== null)) {
                fail(step, `channel ${i} error is ${chans[i].is(Status.Error)}, want ${truth[i].error !== null}`);
            }
            if (chans[i].is(Status.Loading) !== loading(i)) {
                fail(step, `channel ${i} loading is ${chans[i].is(Status.Loading)}, want ${loading(i)}`);
            }
            if (seenLoading[i] !== loading(i)) {
                fail(step, `channel ${i}'s loading reader saw ${seenLoading[i]}, want ${loading(i)}`);
            }
        }
        if (seenAll !== all.join("|")) {
            fail(step, `the reader of every channel saw ${seenAll}, want ${all.join("|")}`);
        }
        if (errors.length !== 0) {
            fail(step, `${errors.length} errors reached the owner`);
        }
    };

    for (let step = 0; step < steps && failures.length === 0; step++) {
        stepNow = step;
        const op = ri(10);
        try {
            if (op < 4) {
                startPost();
            } else if (op < 8) {
                settleOne(rnd() < 0.7);
            } else {
                const i = ri(NN);
                if (rnd() < 0.5) {
                    const tok = token();
                    const updater = (v: string) => v + tok;
                    c.set(chans[i], updater);
                    enter(i, null, updater);
                } else {
                    const v = "p" + token();
                    c.set(chans[i], v);
                    enter(i, null, v);
                }
            }
        } catch (e) {
            fail(step, `threw ${e && (e.message || (e.error && e.error.message))}`);
        }
        await micro();
        check(step);
    }
    /** Every post can settle: none waits on a post that waits on it. */
    for (let guard = 0; guard < 10000 && failures.length === 0; guard++) {
        if (!settleOne(true)) {
            break;
        }
        await micro();
    }
    await micro();
    if (failures.length === 0) {
        stepNow = steps;
        check(steps);
        const open = posts.filter((p) => p.state === "open");
        if (open.length > 0) {
            fail(steps, `${open.length} posts never settled`);
        }
    }
    c.dispose(r);
    return failures;
}

describe("post fuzz", () => {
    test("channels show every unsettled and settled write in order, and the errors of failed posts, over 300 random runs", async () => {
        const failures: string[] = [];
        for (let seed = 1; seed <= 300 && failures.length === 0; seed++) {
            failures.push(...(await runPosts(seed, 60)));
        }
        expect(failures).toEqual([]);
    });
});

describe("post fuzz: a post fn that throws", () => {
    /** Only its writes to its own channel are dropped: its other writes are
     *  plain, and land as a c.set() before a throw in any run does. */
    test("writes nothing to its channel, and lands its plain writes", () => {
        const a = c.channel("a");
        const b = c.channel("b");
        /** The c of the root that posts writes plain from the post fn. */
        const err = new Error("x");
        let caught: unknown = null;
        try {
            c.root((rc) => {
                rc.post(a, (cx) => {
                    cx.set(a, "a1");
                    cx.set(b, "b1");
                    rc.set(b, (v) => v + "2");
                    cx.set(a, (v) => v + "4");
                    throw err;
                });
            });
        } catch (e) {
            caught = e;
        }
        expect(caught === err || (caught !== null && (caught as Mark).error === err)).toBe(true);
        expect(c.peek(a)).toBe("a");
        expect(c.peek(b)).toBe("b12");
        expect(a.is(Status.Loading)).toBe(false);
        expect(b.is(Status.Loading)).toBe(false);
    });
});

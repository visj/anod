import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Channel, Defect, Post, ReadonlySignal, Task } from "#anod";
import type { Reader } from "#anod-internal";

/** What a reader records of an error. */
type Mark = { error: unknown };
/** A load a task started: answered with the server's string when it began. */
interface Load { snapshot: string; resolve: (value: string) => void }
/** A waiting spawn: how often it ran and resumed, and what it resumed with. */
interface Waiter { runs: number; done: number; got: unknown; want: () => unknown }
interface PostRec { target: number; state: "open" | "ok" | "failed"; send: ((ok: boolean) => void) | null }

/* Fuzz: posts to channels that mirror a server, read by tasks that   */
/* load, with loads, reloads, pushes and posts answered in any order. */
/* -------------------------------------------------------------------- */

/**
 * Each run has a fake server that holds one string per channel, and one
 * client: a channel per string, and posts that append a token to it. A
 * post shows its token at once, as an updater, and sends its request in
 * turn; the test answers it later, which is when the server appends the
 * token, or fails it. An answer may bring the server's whole string,
 * which the post writes in place of its guess; a post that will get the
 * whole string may skip the guess. A post's answer may also push the
 * server's string of another channel that no post is writing: a plain
 * write, as a post's write to anything but its own channel is.
 *
 * Tasks that load read the channels, as ordinary readers: one per
 * channel refetches the server's string whenever the channel changes or
 * a dep changes; one per channel loads a value made from the client's
 * string. A load gets what it asked for as it was when it started,
 * however late it answers: the stale snapshot of a real fetch.
 *
 * Steps start posts, answer or fail requests that were sent, answer
 * loads (also ones a re-run dropped long ago), change a dep the tasks
 * read, refresh a task or a channel, write the server's string to a
 * channel as a push, and acknowledge a channel (an updater that keeps
 * its value).
 *
 * Checked: a channel never shows a token twice, and never one of a post
 * that failed; it holds an error exactly from the failure of a post to
 * it until the next write to it lands (c.error() on the global c, on a
 * root and in a reader gives it), and no failure reaches a recover
 * handler; a channel in error still gives its value on every read, with
 * the failed posts' writes taken out; and whenever nothing is in flight,
 * each channel holds exactly what the server holds, error or not, each
 * refetch task holds the server's string, each task made from a channel
 * holds what it makes of it, and every spawn that waits on a channel or
 * a task (from a step, with an array, with a callback) has resumed with
 * it, or with the channel's error. One client that sends in turn never
 * needs a refetch to agree with the server.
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

async function micro() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
    }
}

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

/** What a task makes of a client's string. */
function made(v: string) {
    return "<" + v + ">";
}

async function runServer(seed: number, steps: number) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    let fresh = 0;
    const token = () => "+" + (fresh++);
    const failures: string[] = [];
    const fail = (step: number, msg: string) => failures.push(`seed ${seed} step ${step}: ${msg}`);

    const NT = 1 + ri(2);
    const server: string[] = [];
    const chans: Channel<string>[] = [];
    /** The error each channel should hold, or null. */
    const error: (Error | null)[] = [];
    /** Refetch tasks, and tasks made from the client's string. */
    const remote: Task<string>[] = [];
    const derived: Task<string>[] = [];
    /** Loads that have not been answered: some belong to runs long dropped. */
    const loads: Load[] = [];
    const rev = c.signal(0);
    const failedTokens: string[] = [];
    const errors: unknown[] = [];
    for (let i = 0; i < NT; i++) {
        server.push("s" + i);
        chans.push(c.channel("s" + i));
        error.push(null);
    }
    /** Changed 2026-11-29: a root's context is for the code in its tree:
     *  the posts and reads made through it at idle go through closures
     *  its fn defines, as a listener's would. */
    let rootPost!: (channel: Channel<string>, fn: (c: Post) => void) => void;
    let rootError!: (channel: Channel<string>) => Defect | null;
    const r = c.root((cx) => {
        rootPost = (channel, fn) => cx.post(channel, fn);
        rootError = (channel) => cx.error(channel);
        cx.recover((err) => { errors.push(err); });
        for (let i = 0; i < NT; i++) {
            /** Runs again on any change of the channel: its value, its error, its loading,
             *  which it asks for with c.loading(). */
            remote.push(cx.task((c) => {
                c.get(rev);
                c.error(chans[i]);
                c.loading(chans[i]);
                c.suspend(new Promise<string>((resolve) => {
                    loads.push({ snapshot: server[i], resolve });
                }), (v) => v);
            }, "s" + i));
            /** Reads a failed channel's value, the failed writes taken out: it never fails. */
            derived.push(cx.task((c) => {
                c.get(rev);
                const v = c.get(chans[i]);
                c.suspend(new Promise<string>((resolve) => {
                    loads.push({ snapshot: made(v), resolve });
                }), (v) => v);
            }, made("s" + i)));
        }
    });
    /** Watching effects, so loads start and settle as in an app. */
    const seen: (string | Mark)[] = [];
    const seenRemote: (string | Mark)[] = [];
    const seenDerived: (string | Mark)[] = [];
    const seenErr: unknown[] = [];
    const errorOf = (defect: Defect | null) => (defect === null ? null : defect.error);
    const read = (c: Reader, node: ReadonlySignal<string>): string | Mark => {
        try {
            return c.get(node);
        } catch (e) {
            return errMark(e.error);
        }
    };
    const watchRoot = c.root((cx) => {
        cx.recover((err) => { errors.push(err); });
        for (let i = 0; i < NT; i++) {
            cx.effect((c) => { seen[i] = read(c, chans[i]); });
            cx.effect((c) => { seenErr[i] = errorOf(c.error(chans[i])); });
            cx.effect((c) => { seenRemote[i] = read(c, remote[i]); });
            cx.effect((c) => { seenDerived[i] = read(c, derived[i]); });
        }
    });
    /** What each channel should show when nothing is in flight: its value, error or not. */
    const truth = (i: number) => server[i];
    const truthDerived = (i: number) => made(server[i]);
    /** What a waiter on a channel resumes with: onReject gets a failed channel's error. */
    const waited = (i: number) => (error[i] !== null ? errMark(error[i]) : server[i]);
    /** Waiters of every form: each run must resume, with what they wait on holds. */
    const waiters: Waiter[] = [];
    const waitRoot = c.root((cx) => {
        cx.recover((err) => { errors.push(err); });
        const got = (w: Waiter) => (v: string) => {
            w.got = v;
            w.done++;
        };
        const rejected = (w: Waiter) => (e: Defect) => {
            w.got = errMark(e.error);
            w.done++;
        };
        for (let i = 0; i < NT; i++) {
            const j = ri(NT);
            const single: Waiter = { runs: 0, done: 0, got: null, want: () => waited(i) };
            /** Waits on the channel from a step, after a promise. */
            cx.spawn((c) => {
                single.runs++;
                c.suspend(Promise.resolve(), () => {
                    c.suspend(chans[i], got(single), rejected(single));
                });
            });
            /** An array fails with the first of its channels that holds an error. */
            const both: Waiter = {
                runs: 0, done: 0, got: null,
                want: () => (error[i] !== null ? errMark(error[i]) : error[j] !== null ? errMark(error[j]) : server[i] + "|" + server[j])
            };
            cx.spawn((c) => {
                both.runs++;
                c.suspend([chans[i], chans[j]], (vs) => {
                    both.got = vs.join("|");
                    both.done++;
                }, rejected(both));
            });
            const called: Waiter = { runs: 0, done: 0, got: null, want: () => waited(i) };
            cx.spawn((c) => {
                called.runs++;
                c.suspend(chans[i], got(called), rejected(called));
            });
            /** Waits on the refetch task, which never fails. */
            const fetched: Waiter = { runs: 0, done: 0, got: null, want: () => server[i] };
            cx.spawn((c) => {
                fetched.runs++;
                c.suspend(remote[i], got(fetched), rejected(fetched));
            });
            waiters.push(single, both, called, fetched);
        }
    });

    const posts: PostRec[] = [];
    const openOn = (i: number) => posts.some((p) => p.target === i && p.state === "open");
    const startPost = () => {
        const i = ri(NT);
        const j = rnd() < 0.3 ? ri(NT) : -1;
        const tok = token();
        const post: PostRec = { target: i, state: "open", send: null };
        posts.push(post);
        const full = rnd() < 0.5;
        const guessing = !full || rnd() < 0.7;
        const guess = (cx: Post) => {
            if (guessing) {
                cx.set(chans[i], (v) => v + tok);
                error[i] = null;
            }
        };
        /** The server takes the token when the request is answered. */
        const process = () => {
            server[i] += tok;
            return server[i];
        };
        const answer = (cx: Post, string: string) => {
            if (full) {
                cx.set(chans[i], string);
                error[i] = null;
            }
            /** A push of another channel: only when the client isn't ahead of the server there. */
            if (j !== -1 && j !== i && !openOn(j)) {
                cx.set(chans[j], server[j]);
                error[j] = null;
            }
            post.state = "ok";
        };
        const settle = (resolve: (value: string) => void, reject: (error: unknown) => void) => {
            post.send = (ok) => {
                if (ok) {
                    resolve(process());
                } else {
                    const e = new Error("failed " + tok);
                    post.state = "failed";
                    failedTokens.push(tok);
                    error[i] = e;
                    reject(e);
                }
            };
        };
        const send = rnd() < 0.5 ? rootPost : (channel: Channel<string>, fn: (c: Post) => void) => c.post(channel, fn);
        if (rnd() < 0.5) {
            send(chans[i], (cx) => {
                guess(cx);
                /** The setup form: the answer is the post's step. */
                cx.suspend(settle, (string) => answer(cx, string));
            });
        } else {
            send(chans[i], (cx) => {
                guess(cx);
                cx.suspend(() => new Promise<string>(settle), (string) => answer(cx, string));
            });
        }
    };
    const answerPost = (ok: boolean) => {
        const ready = posts.filter((p) => p.state === "open" && p.send !== null);
        if (ready.length === 0) {
            return false;
        }
        const post = ready[ri(ready.length)];
        const send = post.send!;
        post.send = null;
        send(ok);
        return true;
    };
    const answerLoad = () => {
        if (loads.length === 0) {
            return false;
        }
        const load = loads.splice(ri(loads.length), 1)[0];
        load.resolve(load.snapshot);
        return true;
    };

    const check = (step: number) => {
        for (let i = 0; i < NT; i++) {
            if (chans[i].is(Status.Error) !== (error[i] !== null)) {
                fail(step, `channel ${i} error is ${chans[i].is(Status.Error)}, want ${error[i] !== null}`);
            }
            /** The global c and a root read the error without subscribing; a reader subscribes. */
            const globalErr = errorOf(c.error(chans[i]));
            const rootErr = errorOf(rootError(chans[i]));
            if (globalErr !== error[i] || rootErr !== error[i] || seenErr[i] !== error[i]) {
                fail(step, `channel ${i}'s error is ${show(errMark(globalErr))} (root ${show(errMark(rootErr))}, its reader saw ${show(errMark(seenErr[i]))}), want ${show(errMark(error[i]))}`);
            }
            if (c.loading(chans[i]) !== chans[i].is(Status.Loading)) {
                fail(step, `channel ${i}'s global c.loading() is ${c.loading(chans[i])}, its state ${chans[i].is(Status.Loading)}`);
            }
            /** Error or not, a read gives the value. */
            const value = c.peek(chans[i]);
            if (typeof value !== "string") {
                fail(step, `channel ${i} is ${show(value)}, want a string`);
                continue;
            }
            const parts = value.split("+").slice(1);
            if (new Set(parts).size !== parts.length) {
                fail(step, `channel ${i} shows a token twice: ${value}`);
            }
            for (let k = 0; k < failedTokens.length; k++) {
                if (parts.includes(failedTokens[k].slice(1))) {
                    fail(step, `channel ${i} shows the token of a failed post: ${value}`);
                }
            }
        }
        if (errors.length !== 0) {
            fail(step, `${errors.length} errors reached an owner: ${show(errors[0])}`);
        }
        const quiet = loads.length === 0 && posts.every((p) => p.state !== "open") &&
            chans.every((t) => !t.is(Status.Loading)) &&
            remote.every((t) => !t.is(Status.Loading)) &&
            derived.every((t) => !t.is(Status.Loading));
        if (quiet) {
            for (let i = 0; i < NT; i++) {
                if (!same(c.peek(chans[i]), truth(i))) {
                    fail(step, `channel ${i} holds ${show(c.peek(chans[i]))}, the server ${show(truth(i))}`);
                }
                if (!same(seen[i], truth(i))) {
                    fail(step, `channel ${i}'s reader saw ${show(seen[i])}, the server ${show(truth(i))}`);
                }
                if (c.peek(remote[i]) !== server[i] || seenRemote[i] !== server[i]) {
                    fail(step, `refetch task ${i} holds ${show(c.peek(remote[i]))} (its reader saw ${show(seenRemote[i])}), the server ${server[i]}`);
                }
                const want = truthDerived(i);
                /** It never fails: a Defect it held would show as an error. */
                const got = derived[i].is(Status.Error) ? errMark((c.peek(derived[i]) as Defect).error) : c.peek(derived[i]);
                if (!same(got, want) || !same(seenDerived[i], want)) {
                    fail(step, `task ${i} made from the channel holds ${show(got)} (its reader saw ${show(seenDerived[i])}), want ${show(want)}`);
                }
            }
            for (let k = 0; k < waiters.length; k++) {
                const w = waiters[k];
                if (w.done !== w.runs) {
                    fail(step, `waiter ${k} ran ${w.runs} times and resumed ${w.done}`);
                } else if (!same(w.got, w.want())) {
                    fail(step, `waiter ${k} got ${show(w.got)}, want ${show(w.want())}`);
                }
            }
        }
    };

    await micro();
    for (let step = 0; step < steps && failures.length === 0; step++) {
        const op = ri(14);
        try {
            if (op < 3) {
                startPost();
            } else if (op < 6) {
                answerPost(rnd() < 0.75);
            } else if (op < 9) {
                answerLoad();
            } else if (op === 9) {
                c.set(rev, step + 1);
            } else if (op === 10) {
                const k = ri(3);
                if (k === 2) {
                    // @ts-expect-error: a channel is not refreshable; this pins that refreshing one keeps the run consistent
                    c.refresh(chans[ri(NT)]);
                } else {
                    c.refresh((k === 0 ? remote : derived)[ri(NT)]);
                }
            } else if (op < 13) {
                const i = ri(NT);
                /** A push: only when the client isn't ahead of the server. */
                if (!openOn(i)) {
                    c.set(chans[i], server[i]);
                    error[i] = null;
                }
            } else {
                /** An acknowledgement: a write that keeps the value, and ends an error. */
                const i = ri(NT);
                c.set(chans[i], (v) => v);
                error[i] = null;
            }
        } catch (e) {
            fail(step, `threw ${show(e)}`);
        }
        await micro();
        check(step);
    }
    /** Let everything settle: every post and every load is answered. */
    for (let guard = 0; guard < 10000 && failures.length === 0; guard++) {
        const moved = answerPost(true) || answerLoad();
        await micro();
        if (!moved) {
            break;
        }
    }
    await micro();
    if (failures.length === 0) {
        check(steps);
        if (posts.some((p) => p.state === "open")) {
            fail(steps, "a post never settled");
        }
        for (let i = 0; i < NT; i++) {
            if (chans[i].is(Status.Loading) || !same(c.peek(chans[i]), truth(i))) {
                fail(steps, `in the end channel ${i} holds ${show(c.peek(chans[i]))} (loading ${chans[i].is(Status.Loading)}), the server ${show(truth(i))}`);
            }
        }
        /** Under an error, the channel kept what the server holds: an acknowledgement shows it. */
        for (let i = 0; i < NT; i++) {
            if (error[i] !== null) {
                c.set(chans[i], (v) => v);
                error[i] = null;
            }
        }
        for (let guard = 0; guard < 10000 && failures.length === 0; guard++) {
            const moved = answerLoad();
            await micro();
            if (!moved) {
                break;
            }
        }
        check(steps + 1);
        for (let i = 0; i < NT; i++) {
            if (c.peek(chans[i]) !== server[i]) {
                fail(steps + 1, `acknowledged, channel ${i} holds ${show(c.peek(chans[i]))}, the server ${server[i]}`);
            }
        }
    }
    c.dispose(waitRoot);
    c.dispose(watchRoot);
    c.dispose(r);
    return failures;
}

describe("post fuzz with loads", () => {
    test("a client that sends in turn agrees with the server whenever nothing is in flight, over 300 random runs", async () => {
        const failures: string[] = [];
        for (let seed = 1; seed <= 300 && failures.length === 0; seed++) {
            failures.push(...(await runServer(seed, 70)));
        }
        expect(failures).toEqual([]);
    });
});

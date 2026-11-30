import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Channel, Defect, Effect, EffectReader, Post, RootContext, Task } from "#anod";

/**
 * Round 10, writable tasks, channels and posts: the post log under
 * out-of-order settles, where a post's failure goes, contexts that ended,
 * and what a channel holds. Ported to channel(value) and
 * c.post(channel, fn, arg) (2026-11-28): the tests of posts to computed
 * tasks were deleted, as posts write optimistically only to a channel.
 */

const settle = async (n = 20) => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};


function catching(fn: () => unknown): unknown {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/**
 * The value under a channel's error: c.peek() gives it, and an updater
 * that keeps it is given the same. It is a write, so it ends the error:
 * call it last.
 */
function beneath<T>(ch: Channel<T>): T {
    const peeked = c.peek(ch);
    let value!: T;
    c.set(ch, (v) => (value = v));
    expect(value).toBe(peeked);
    return value;
}

describe("channel(value)", () => {
    /** VERDICT: BUG. c.task(promise) did not hold the promise: the task
     *  was loading at once, and later held what the promise resolved to (a
     *  rejecting one failed it). Why wrong: "A task made from a value, with
     *  no fn: only writes change it". Root cause: keepPrev returned the
     *  seed, and startAsync adopted any thenable a task's fn returned.
     *  SKEPTIC: CONFIRMED.
     *  PORTED to channel(value) (2026-11-28): c.task(value) is gone. */
    test("a promise is a value: channel(promise) holds it, and is not loading", async () => {
        const d = deferred();
        const t = c.channel(d.promise);
        expect(t.is(Status.Loading)).toBe(false);
        d.resolve(5);
        await settle();
        expect(c.peek(t)).toBe(d.promise);
    });

    /** VERDICT: BUG (same root cause as above). A value task made from a
     *  fetch body (a ReadableStream, which has Symbol.asyncIterator)
     *  consumed the stream. SKEPTIC: CONFIRMED.
     *  PORTED to channel(value) (2026-11-28). */
    test("an async iterable is a value: channel(response.body) holds the stream untouched", async () => {
        const body = new Response("abc").body;
        const t = c.channel(body);
        await settle();
        expect(c.peek(t)).toBe(body);
        expect(body!.locked).toBe(false);
    });

    describe("pinned (passing)", () => {
        /** Changed 2026-11-28 (channels): a channel has no owner, so the
         *  effect running again does not dispose the one it made. */
        test("one made in an effect is not disposed when the effect runs again, and a post on it settles as usual", () => {
            const s = c.signal(0);
            const chans: Channel<number>[] = [];
            const answers: ((value: void | PromiseLike<void>) => void)[] = [];
            c.effect((c) => {
                c.get(s);
                const t = c.channel(1);
                chans.push(t);
                c.post(t, (c) => {
                    c.set(t, 2);
                    c.suspend((resolve) => { answers.push(resolve); });
                });
            });
            c.set(s, 1);
            expect(chans[0].is(Status.Disposed)).toBe(false);
            expect(answers.length).toBe(2);
            expect(catching(() => answers[0]())).toBe(null);
            answers[1]();
            expect([c.peek(chans[0]), chans[0].is(Status.Loading)]).toEqual([2, false]);
            expect([c.peek(chans[1]), chans[1].is(Status.Loading)]).toEqual([2, false]);
        });

        /** Changed 2026-11-28 (channels): a failed post leaves its error on
         *  the channel, so the waiter resumes with its onReject. */
        test("waited on by a task: a failed post resumes the waiter with its onReject", async () => {
            const v = c.channel(1);
            const t2 = c.task((c) => c.suspend(v, (x) => x * 10, (e) => (e.error as Error).message));
            c.effect((c) => { c.get(t2); });
            await settle();
            expect(c.peek(t2)).toBe(10);
            let fail!: (error?: unknown) => void;
            c.post(v, (c) => {
                c.set(v, 2);
                c.suspend((resolve, reject) => { fail = reject; });
            });
            await settle();
            expect(t2.is(Status.Loading)).toBe(true);
            fail(new Error("offline"));
            await settle();
            expect([c.peek(t2), t2.is(Status.Loading), v.is(Status.Error)]).toEqual(["offline", false, true]);
        });
    });
});

describe("a post through a context that has ended", () => {
    /** VERDICT: BUG. A root's or a sync effect's `c` that was disposed
     *  still posted, while c.set() and c.batch() on the same `c` threw
     *  ENDED. Why wrong: guide basics ("The context of a node that has run
     *  again or was disposed has ended, and its c.batch() throws without
     *  running fn, as its c.set() does"). Root cause: post() skipped the
     *  disposed check that isStep() gives set/touch/batch.
     *  SKEPTIC: CONFIRMED. */
    test("a disposed root's or effect's c.post() throws, and fn never runs", () => {
        const t = c.channel(1);
        let rc!: RootContext, ec!: EffectReader;
        // oxlint-disable-next-line anod/no-context-escape -- what a disposed context's post does
        const r = c.root((c) => { rc = c; });
        // oxlint-disable-next-line anod/no-context-escape -- what a disposed context's post does
        const e = c.effect((c) => { ec = c; });
        c.dispose(r);
        c.dispose(e);
        expect(catching(() => rc.set(t, 9))).not.toBe(null);
        expect(catching(() => rc.batch(() => {}))).not.toBe(null);
        let ran = 0;
        const fromRoot = catching(() => rc.post(t, (c) => { ran++; c.set(t, 2); }));
        const fromEffect = catching(() => ec.post(t, (c) => { ran++; c.set(t, 3); }));
        expect([fromRoot !== null, fromEffect !== null, ran, c.peek(t), t.is(Status.Loading)]).toEqual([true, true, 0, 1, false]);
    });
});

describe("posts and their request", () => {
    describe("pinned (passing)", () => {
        /** The callback form of D5 (dropped with async fns): a fn or a step
         *  that throws after c.suspend(request) sends no request.
         *  Changed 2026-11-28 (channels): the fn's throw goes to the caller
         *  of c.post(), and the channel never sees that post; the step's
         *  fails its post, which is the channel's error. */
        test("a fn or a step that throws after c.suspend() sends no request", async () => {
            const t = c.channel(1);
            let sent = 0;
            let answer!: (value: void | PromiseLike<void>) => void;
            const thrown = catching(() => {
                c.post(t, (c) => {
                    c.set(t, 2);
                    c.suspend(() => { sent++; });
                    throw new Error("invalid");
                });
            });
            expect((thrown as Defect<Error>).error.message).toBe("invalid");
            expect([c.peek(t), t.is(Status.Loading), t.is(Status.Error)]).toEqual([1, false, false]);
            c.post(t, (c) => {
                c.suspend((resolve) => { answer = resolve; }, () => {
                    c.set(t, 3);
                    c.suspend(() => { sent++; });
                    throw new Error("invalid");
                });
            });
            expect(catching(() => answer())).toBe(null);
            await settle();
            expect([t.is(Status.Loading), t.is(Status.Error), (c.error(t)!.error as Error).message]).toEqual([false, true, "invalid"]);
            expect(sent).toBe(0);
            expect(beneath(t)).toBe(1);
        });
    });

    /** VERDICT: UNCLEAR. A listener that writes through the `c` of a post
     *  parked at a request did not land at once (PostProto.set queued
     *  every write while FLAG_LOADING as a step's).
     *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION).
     *  PORTED to callbacks (2026-11-28), and to channels (2026-11-28):
     *  outside its fn and steps, a post's context writes as from outside. */
    test("a listener's write through a parked post's c lands at once, as through a parked node's", async () => {
        /** Changed 2026-11-29: a context is for the code in its fn: the
         *  listener is defined in the post's fn. */
        const t = c.channel(1);
        let listener!: () => void;
        c.post(t, (c) => {
            listener = () => c.set(t, 3);
            c.set(t, 2);
            c.suspend(() => {}, () => {});
        });
        await settle();
        listener();
        const now = c.peek(t);
        await settle();
        expect(now).toBe(3);
    });
});

describe("failure routing", () => {
    /** Changed 2026-11-28 (channels), replacing D7: a post has no owner.
     *  Its failure is its channel's error, and goes to no c.recover()
     *  handler, whether the owner that posted is alive or disposed, and is
     *  not thrown to the caller of reject(). */
    test("a post whose effect was disposed fails on its channel, and the live root's handler is not called", () => {
        const qty = c.channel(1);
        let fail!: (error?: unknown) => void;
        const errs = [];
        let eff;
        const r = c.root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            eff = c.effect((c) => {
                c.post(qty, (c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
        });
        c.dispose(eff);
        const thrown = catching(() => fail(new Error("offline")));
        expect([thrown, errs.length]).toEqual([null, 0]);
        expect([qty.is(Status.Error), (c.error(qty)!.error as Error).message]).toEqual([true, "offline"]);
        expect(beneath(qty)).toBe(1);
        c.dispose(r);
    });

    test("a post from a live effect fails on its channel: the effect neither fails nor runs again, and its handler is not called", () => {
        const qty = c.channel(1);
        let fail!: (error?: unknown) => void;
        const errs = [];
        let runs = 0;
        let eff!: Effect;
        const r = c.root((c) => {
            eff = c.effect((c) => {
                runs++;
                c.recover((e) => { errs.push(e); return true; });
                c.post(qty, (c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
        });
        const thrown = catching(() => fail(new Error("offline")));
        expect([thrown, errs.length, runs, eff.is(Status.Error)]).toEqual([null, 0, 1, false]);
        expect([qty.is(Status.Error), (c.error(qty)!.error as Error).message, c.peek(qty)]).toEqual([true, "offline", 1]);
        c.dispose(r);
    });

    test("a post whose whole tree was disposed fails on its channel: reject() throws nothing, and a disposed root's handler is not called", () => {
        const qty = c.channel(1);
        let fail!: (error?: unknown) => void;
        const errs = [];
        const r = c.root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            c.effect((c) => {
                c.post(qty, (c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
        });
        c.dispose(r);
        const thrown = catching(() => fail(new Error("offline")));
        expect([thrown, errs.length]).toEqual([null, 0]);
        expect([qty.is(Status.Error), (c.error(qty)!.error as Error).message]).toEqual([true, "offline"]);
        expect(beneath(qty)).toBe(1);
    });

    describe("pinned (passing)", () => {
        /** Changed 2026-11-28 (channels): flipped, a failed post leaves its
         *  error on the channel. */
        test("a failed post leaves its error on the channel: a reader's c.error() gives it", () => {
            const qty = c.channel(1);
            let fail!: (error?: unknown) => void;
            const seen: (Defect | null)[] = [];
            c.root((c) => {
                c.effect((c) => { seen.push(c.error(qty)); });
                c.post(qty, (c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
            fail(new Error("offline"));
            expect(seen.length).toBeGreaterThan(1);
            expect(seen.slice(0, -1).every((e) => e === null)).toBe(true);
            expect((seen[seen.length - 1]!.error as Error).message).toBe("offline");
        });

        /** Changed 2026-11-28 (channels): read by a reader of the error,
         *  not by a recover handler. */
        test("a reader told of the failure reads the channel no longer loading, and the write taken back", () => {
            const t = c.channel(1);
            let fail!: (error?: unknown) => void;
            const seen: ((string | boolean)[])[] = [];
            c.root((c) => {
                c.effect((c) => {
                    const err = c.error(t);
                    if (err !== null) {
                        seen.push([(err.error as Error).message, c.loading(t)]);
                    }
                });
                c.post(t, (c) => {
                    c.set(t, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
            fail(new Error("offline"));
            expect(seen).toEqual([["offline", false]]);
            expect(beneath(t)).toBe(1);
        });

        /** Changed 2026-11-28 (channels): posted from a reader of the
         *  error, not from a recover handler. */
        test("a retry posted from a reader of the error takes over cleanly, and its write ends the error", () => {
            const t = c.channel(1);
            const open: { attempt: number; resolve(value?: unknown): void; reject(error: unknown): void }[] = [];
            function inc(c: Post, attempt: number) {
                c.set(t, (n) => n + 1);
                c.suspend((resolve, reject) => { open.push({ attempt, resolve, reject }); });
            }
            c.root((c) => {
                c.effect((c) => {
                    if (c.error(t) !== null && open.length === 1) {
                        c.post(t, inc, 2);
                    }
                });
                c.post(t, inc, 1);
            });
            open[0].reject(new Error("offline"));
            expect(open.length).toBe(2);
            expect([c.peek(t), t.is(Status.Loading), t.is(Status.Error)]).toEqual([2, true, false]);
            open[1].resolve();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([2, false]);
        });

        /** Changed 2026-11-28 (channels): the spawn's handlers are not
         *  called; the failure is the channel's, and the other post's
         *  later settle, whose write came before the failure, keeps it. */
        test("a post made in a spawn that ran again fails on its channel, and the spawn's handlers are not called", async () => {
            const s = c.signal(0);
            const t = c.channel(1);
            const answers: { resolve: () => void; reject: (error?: unknown) => void }[] = [];
            const errs = [];
            c.root((c) => {
                c.spawn((c) => {
                    c.recover(() => { errs.push(1); return true; });
                    c.get(s);
                    c.post(t, (c) => {
                        c.set(t, (n) => n + 1);
                        c.suspend((resolve, reject) => { answers.push({ resolve, reject }); });
                    });
                });
            });
            await settle();
            c.set(s, 1);
            await settle();
            expect(c.peek(t)).toBe(3);
            answers[0].reject(new Error("offline"));
            await settle();
            expect([t.is(Status.Error), t.is(Status.Loading), errs.length]).toEqual([true, true, 0]);
            answers[1].resolve();
            await settle();
            expect([t.is(Status.Error), t.is(Status.Loading)]).toEqual([true, false]);
            expect(beneath(t)).toBe(2);
        });
    });
});

describe("pinned (passing): posts that settle out of order", () => {
    /** A promise the fn returns ends the post when it settles, in no
     *  order: the log keeps each post's writes in its own place. A request
     *  given to c.suspend() is sent in the post's turn.
     *  Changed 2026-11-28 (channels): a failure leaves the channel in
     *  error over the value with the post's writes taken back. */
    test("the newer post settles, then the older fails: only the older's updater is taken back", async () => {
        const qty = c.channel(1);
        const d1 = deferred(), d2 = deferred();
        c.post(qty, (c) => { c.set(qty, (n) => n + 1); return d1.promise; });
        c.post(qty, (c) => { c.set(qty, (n) => n + 10); return d2.promise; });
        expect(c.peek(qty)).toBe(12);
        d2.resolve();
        await settle();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([12, true]);
        d1.reject(new Error("offline"));
        await settle();
        expect([qty.is(Status.Error), qty.is(Status.Loading), (c.error(qty)!.error as Error).message]).toEqual([true, false, "offline"]);
        expect(beneath(qty)).toBe(11);
    });

    test("values: the newer fails first, the older's value is under the error, and the older's settle keeps the error", async () => {
        const qty = c.channel(1);
        const d1 = deferred(), d2 = deferred();
        c.post(qty, (c) => { c.set(qty, 5); return d1.promise; });
        c.post(qty, (c) => { c.set(qty, 7); return d2.promise; });
        expect(c.peek(qty)).toBe(7);
        d2.reject(new Error("offline"));
        await settle();
        expect([qty.is(Status.Error), qty.is(Status.Loading)]).toEqual([true, true]);
        d1.resolve();
        await settle();
        expect([qty.is(Status.Error), qty.is(Status.Loading)]).toEqual([true, false]);
        expect(beneath(qty)).toBe(5);
    });

    test("both fail, newer first: the value from before both, with the last error", async () => {
        const qty = c.channel(1);
        const d1 = deferred(), d2 = deferred();
        c.post(qty, (c) => { c.set(qty, (n) => n * 2); return d1.promise; });
        c.post(qty, (c) => { c.set(qty, (n) => n + 3); return d2.promise; });
        expect(c.peek(qty)).toBe(5);
        d2.reject(new Error("a"));
        await settle();
        expect([(c.error(qty)!.error as Error).message, c.peek(qty)]).toEqual(["a", 2]);
        d1.reject(new Error("b"));
        await settle();
        expect([(c.error(qty)!.error as Error).message, qty.is(Status.Loading)]).toEqual(["b", false]);
        expect(beneath(qty)).toBe(1);
    });

    test("a plain updater between two posts is replayed on the new base when the first fails", () => {
        const t = c.channel(1);
        const r: [() => void, (error?: unknown) => void][] = [];
        c.post(t, (c) => { c.set(t, (n) => n + 1); c.suspend((a, b) => { r.push([a, b]); }); });
        c.set(t, (n) => n * 2);
        c.post(t, (c) => { c.set(t, (n) => n + 10); c.suspend((a, b) => { r.push([a, b]); }); });
        expect(c.peek(t)).toBe(14);
        r[0][1](new Error("offline"));
        expect([t.is(Status.Error), t.is(Status.Loading)]).toEqual([true, true]);
        r[1][0]();
        expect([t.is(Status.Error), t.is(Status.Loading)]).toEqual([true, false]);
        expect(beneath(t)).toBe(12);
    });

    /** Changed 2026-11-28 (channels): a post writes optimistically only to
     *  its own channel, so only that write is taken back. */
    test("a batch in a post's step lands together, and on failure only the write to its channel is taken back", async () => {
        const t = c.channel(1);
        const u = c.channel(1);
        const seen: ((string | number)[])[] = [];
        c.effect((c) => { seen.push([c.error(t) !== null ? "error" : c.get(t), c.get(u)]); });
        const d = deferred();
        let fail!: (error?: unknown) => void;
        c.post(t, (c) => {
            c.suspend(d.promise, () => {
                c.batch((c) => { c.set(t, 2); c.set(u, 2); });
                c.suspend((resolve, reject) => { fail = reject; });
            });
        });
        d.resolve();
        await settle();
        /** The post starts t loading, which its reader is told of; the
         *  batch then lands t and u together. */
        expect(seen).toEqual([[1, 1], [1, 1], [2, 2]]);
        fail(new Error("offline"));
        await settle();
        expect(seen[seen.length - 1]).toEqual(["error", 2]);
        expect(beneath(t)).toBe(1);
    });

    test("a post made inside a post sends after it, and both writes stay in order", () => {
        const qty = c.channel(1);
        const answers: ((value: void | PromiseLike<void>) => void)[] = [];
        c.post(qty, (c) => {
            c.set(qty, 2);
            c.post(qty, (c) => {
                c.set(qty, (n) => n * 10);
                c.suspend((resolve) => { answers.push(resolve); });
            });
            c.suspend((resolve) => { answers.push(resolve); });
        });
        expect(c.peek(qty)).toBe(20);
        expect(answers.length).toBe(1);
        answers[0]();
        expect(answers.length).toBe(2);
        answers[1]();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([20, false]);
    });
});

describe("pinned (passing): writes to tasks mid-run", () => {
    test("a task's step that writes the task itself: the write wins over its return, readers see it once", async () => {
        const d = deferred();
        const box = {} as { t: Task<number> };
        const seen: unknown[] = [];
        box.t = c.task<number>((c) => {
            c.suspend(d.promise, () => {
                c.set(box.t, 5);
                return 7;
            });
        });
        c.effect((c) => { seen.push([c.get(box.t), c.loading(box.t)]); });
        d.resolve();
        await settle();
        expect(seen).toEqual([[void 0, true], [5, false]]);
    });

    test("a plain write to a task that waits on another task: the other's later settle does not run or resume it", async () => {
        const d = deferred<number>();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        /** Through an array: the single callback form is the next test. */
        const t2 = c.task<number>((c) => { runs++; c.suspend([t1], (vs) => vs[0] + 1); });
        const seen: ((number | boolean)[])[] = [];
        c.effect((c) => { seen.push([c.get(t2), c.loading(t2)]); });
        c.set(t2, 50);
        d.resolve(1);
        await settle();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
        expect(seen).toEqual([[void 0, true], [50, false]]);
    });

    test("the same with a callback suspend on the task", async () => {
        const d = deferred<number>();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        const t2 = c.task<number>((c) => { runs++; c.suspend(t1, (v) => v + 1); });
        c.effect((c) => { c.get(t2); });
        c.set(t2, 50);
        d.resolve(1);
        await settle();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
    });
});

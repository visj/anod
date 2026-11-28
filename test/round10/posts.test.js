import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Round 10, writable tasks, c.task(value) and posts: the post log under
 * out-of-order settles, posts over tasks that wait on tasks or are
 * parked at a step, contexts that ended, and what a value task holds.
 */

const settle = async (n = 20) => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function catching(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

describe("c.task(value)", () => {
    /** VERDICT: BUG. c.task(promise) does not hold the promise: the task
     *  is loading at once, and later holds what the promise resolves to (a
     *  rejecting one fails it). The same happens to a value task that holds
     *  a promise from a plain write, on its next refresh(). Why wrong: the
     *  guide (posts-and-guards, "Writing to a task") and the d.ts overload
     *  `task<T>(value: T): Task<T>` say "A task made from a value, with no
     *  fn: only writes change it"; here the promise's settle changes it,
     *  and the type says Task<Promise<T>> while c.get() gives T. Only a
     *  function and a node are excluded as values. Root cause: task() makes
     *  the value task with keepPrev as its fn and the value as its seed;
     *  keepPrev returns prev, and the settle path (startAsync) adopts any
     *  thenable a task's fn returns, at the first pull and at every rerun
     *  (refresh, or a post's guess on a failed task). Fix idea: give value
     *  tasks a run that returns the value without the async adoption (or
     *  box it). Hot path? no (creation and refresh of value tasks).
     *  SKEPTIC: CONFIRMED — keepPrev's own comment says a value task "never loads" and the
     *  d.ts type allows any non-function value, yet it loads and adopts the promise; the
     *  user may instead choose to document a promise seed as a one-time load, but code and
     *  docs disagree today. */
    test("a promise is a value: c.task(promise) holds it, and is not loading", async () => {
        const d = deferred();
        const t = c.task(d.promise);
        expect(t.is(Status.Loading)).toBe(false);
        d.resolve(5);
        await settle();
        expect(c.peek(t)).toBe(d.promise);
    });

    /** VERDICT: BUG (same root cause as above). A value task made from a
     *  fetch body (a ReadableStream, which has Symbol.asyncIterator in Bun,
     *  Node and browsers) consumes the stream: the task holds its chunks,
     *  and the body is locked and drained. Why wrong: "only writes change
     *  it" (guide, d.ts). Root cause: keepPrev returns the seed, and
     *  startAsync treats any async iterable a task's fn returns as a stream
     *  (resolveIterator). Hot path? no.
     *  SKEPTIC: CONFIRMED — same root cause as the promise test; silently draining a
     *  stream given as a value is worse than the promise case. One finding with it. */
    test("an async iterable is a value: c.task(response.body) holds the stream untouched", async () => {
        const body = new Response("abc").body;
        const t = c.task(body);
        await settle();
        expect(c.peek(t)).toBe(body);
        expect(body.locked).toBe(false);
    });

    describe("pinned (passing)", () => {
        test("one made in an effect is disposed when the effect runs again, with a post on it unsettled: the post ends cleanly", () => {
            const s = signal(0);
            const tasks = [];
            const answers = [];
            c.effect((c) => {
                c.get(s);
                const t = c.task(1);
                tasks.push(t);
                c.post((c) => {
                    c.set(t, 2);
                    c.suspend((resolve) => { answers.push(resolve); });
                });
            });
            c.set(s, 1);
            expect(tasks[0].is(Status.Disposed)).toBe(true);
            expect(answers.length).toBe(2);
            expect(catching(() => answers[0]())).toBe(null);
            answers[1]();
            expect([c.peek(tasks[1]), tasks[1].is(Status.Loading)]).toEqual([2, false]);
        });

        test("waited on by a task: a failed post resumes the waiter with the value from before the post", async () => {
            const v = c.task(1);
            const t2 = c.task((c) => c.suspend(v, (x) => x * 10));
            c.effect((c) => { c.get(t2); });
            await settle();
            expect(c.peek(t2)).toBe(10);
            let fail;
            root((c) => {
                c.recover(() => true);
                c.post((c) => {
                    c.set(v, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
            await settle();
            expect(t2.is(Status.Loading)).toBe(true);
            fail(new Error("offline"));
            await settle();
            expect([c.peek(t2), t2.is(Status.Loading)]).toEqual([10, false]);
        });
    });
});

describe("a post through a context that has ended", () => {
    /** VERDICT: BUG. A root's or a sync effect's `c` that was disposed
     *  still posts: fn runs and its writes land (here the task shows 2),
     *  while c.set() and c.batch() on the same `c` throw ENDED. Why wrong:
     *  guide basics ("The context of a node that has run again or was
     *  disposed has ended, and its c.batch() throws without running fn, as
     *  its c.set() does"), and async.md ("Anything else it does with an
     *  ended c throws ... so stale code stops at its next use of it"). A
     *  post is a write; a listener an unmounted component left behind keeps
     *  writing through it. A spawn's ended `c` does throw (nodeOf on a
     *  SpawnContext). Its failure then goes to a disposed owner, and the
     *  flush throws it. Root cause: post() calls nodeOf(this), which for a
     *  node returns the node itself with no disposed check; contextSet,
     *  contextTouch and batch go through isStep(), which throws ENDED for a
     *  disposed node. Hot path? no.
     *  SKEPTIC: CONFIRMED — reproduced (fn runs, task shows 3); basics.md/async.md say an
     *  ended `c` throws on use, a spawn's ended `c` does, and post() skips the disposed
     *  check that isStep() gives set/touch/batch. "A post runs to completion" covers a post
     *  already started, not a new one. */
    test("a disposed root's or effect's c.post() throws, and fn never runs", () => {
        const t = c.task(1);
        let rc, ec;
        const r = root((c) => { rc = c; });
        const e = c.effect((c) => { ec = c; });
        c.dispose(r);
        c.dispose(e);
        expect(catching(() => rc.set(t, 9))).not.toBe(null);
        expect(catching(() => rc.batch(() => {}))).not.toBe(null);
        let ran = 0;
        const fromRoot = catching(() => rc.post((c) => { ran++; c.set(t, 2); }));
        const fromEffect = catching(() => ec.post((c) => { ran++; c.set(t, 3); }));
        expect([fromRoot !== null, fromEffect !== null, ran, c.peek(t)]).toEqual([true, true, 0, 1]);
    });
});

describe("posts and their request", () => {
    describe("pinned (passing)", () => {
        /** The callback form of D5 (dropped with async fns): a fn or a step
         *  that throws after c.suspend(request) has failed, and sends no
         *  request. */
        test("a fn or a step that throws after c.suspend() sends no request", async () => {
            const t = c.task(1);
            let sent = 0;
            const caught = [];
            let answer;
            root((c) => {
                c.recover((e) => { caught.push(e); return true; });
                c.post((c) => {
                    c.set(t, 2);
                    c.suspend(() => { sent++; });
                    throw new Error("invalid");
                });
                c.post((c) => {
                    c.suspend((resolve) => { answer = resolve; }, () => {
                        c.set(t, 3);
                        c.suspend(() => { sent++; });
                        throw new Error("invalid");
                    });
                });
            });
            answer();
            await settle();
            expect([c.peek(t), t.is(Status.Loading), caught.length]).toEqual([1, false, 2]);
            expect(sent).toBe(0);
        });
    });

    /** VERDICT: UNCLEAR. A listener that writes through the `c` of an
     *  async post parked at `await c.suspend(...)` does not land at once:
     *  PostProto.set queues it (later(landPost)) and holdTick() lands it two
     *  microtasks on, so a c.peek() right after shows the old value. A
     *  node's `c` parked at a suspend writes at once (the B4 rule, isStep
     *  in contextSet). The guide promises B4 for node contexts only; a post
     *  has no notion of "parked" (FLAG_LOADING covers both a step and the
     *  wait). Signals written through it are deferred the same way. Root
     *  cause: PostProto.set treats every write while FLAG_LOADING as a
     *  step's. Hot path? no.
     *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION), TEST FIXED — as written it parked at
     *  c.suspend(promise), which a post returns as is: anod can't see that park, the
     *  documented plain-await case (async.md). Now it parks at a function request
     *  (FLAG_SUSPEND set), and the write still lands two microtasks late, so the gap is
     *  real; but the guide promises the B4 rule for node runs only.
     *  PORTED to callbacks (2026-11-28): parked at a request with a step,
     *  the write still lands two microtasks late. */
    test("a listener's write through a parked post's c lands at once, as through a parked node's", async () => {
        const t = c.task(1);
        let pc;
        c.post((c) => {
            pc = c;
            c.set(t, 2);
            c.suspend(() => {}, () => {});
        });
        await settle();
        pc.set(t, 3);
        const now = c.peek(t);
        await settle();
        expect(now).toBe(3);
    });
});

describe("failure routing", () => {
    /** D7, decided (2026-11-28): a post outlives the owner that posted,
     *  so its failure goes to the live owners above it. The post takes
     *  the owners above its owner when it starts, and lets them go when it
     *  settles: a disposed effect keeps no owner. A component that posts and unmounts has
     *  its failure reach the app's handler. */
    test("a post whose effect was disposed fails to the live root above it", () => {
        const qty = c.task(1);
        let fail;
        const errs = [];
        let eff;
        root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            eff = c.effect((c) => {
                c.post((c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
        });
        c.dispose(eff);
        const thrown = catching(() => fail(new Error("offline")));
        expect(c.peek(qty)).toBe(1);
        expect([thrown, errs.length]).toEqual([null, 1]);
    });

    test("a post from an effect inside a disposed effect fails to the live root", () => {
        const qty = c.task(1);
        let fail;
        const errs = [];
        let outer;
        const r = root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            outer = c.effect((c) => {
                c.effect((c) => {
                    c.post((c) => {
                        c.set(qty, 2);
                        c.suspend((resolve, reject) => { fail = reject; });
                    });
                });
            });
        });
        c.dispose(outer);
        const thrown = catching(() => fail(new Error("offline")));
        expect(c.peek(qty)).toBe(1);
        expect([thrown, errs.length]).toEqual([null, 1]);
        c.dispose(r);
    });

    test("a post whose whole tree was disposed is thrown to the caller of reject(): a disposed root's handler is not called", () => {
        const qty = c.task(1);
        let fail;
        const errs = [];
        const r = root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            c.effect((c) => {
                c.post((c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
        });
        c.dispose(r);
        const thrown = catching(() => fail(new Error("offline")));
        expect(c.peek(qty)).toBe(1);
        expect(thrown.error.message).toBe("offline");
        expect(errs.length).toBe(0);
    });

    describe("pinned (passing)", () => {
        test("a failed post leaves no error on the task: c.error(task) stays null", () => {
            const qty = c.task(1);
            let fail;
            const seen = [];
            root((c) => {
                c.recover(() => true);
                c.effect((c) => { seen.push(c.error(qty)); });
                c.post((c) => {
                    c.set(qty, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
            fail(new Error("offline"));
            expect(seen.length).toBeGreaterThan(1);
            expect(seen.every((e) => e === null)).toBe(true);
        });

        test("the recover handler reads the task rolled back and no longer loading", () => {
            const t = c.task(1);
            let fail;
            const seen = [];
            root((c) => {
                c.recover(() => { seen.push([c.peek(t), t.is(Status.Loading)]); return true; });
                c.post((c) => {
                    c.set(t, 2);
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
            fail(new Error("offline"));
            expect(seen).toEqual([[1, false]]);
        });

        test("a retry posted from the recover handler takes over cleanly", () => {
            const t = c.task(1);
            const open = [];
            function inc(c, attempt) {
                c.set(t, (n) => n + 1);
                c.suspend((resolve, reject) => { open.push({ attempt, resolve, reject }); });
            }
            root((c) => {
                c.recover(() => { c.post(inc, 2); return true; });
                c.post(inc, 1);
            });
            open[0].reject(new Error("offline"));
            expect(open.length).toBe(2);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([2, true]);
            open[1].resolve();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([2, false]);
        });

        test("a post made in a spawn that ran again fails to the spawn's handlers", async () => {
            const s = signal(0);
            const t = c.task(1);
            const fails = [];
            const errs = [];
            root((c) => {
                c.spawn((c) => {
                    c.recover(() => { errs.push(1); return true; });
                    c.get(s);
                    c.post((c) => {
                        c.set(t, (n) => n + 1);
                        c.suspend((resolve, reject) => { fails.push(reject); });
                    });
                });
            });
            await settle();
            c.set(s, 1);
            await settle();
            expect(c.peek(t)).toBe(3);
            fails[0](new Error("offline"));
            await settle();
            expect([c.peek(t), errs.length]).toEqual([2, 1]);
        });
    });
});

describe("pinned (passing): posts that settle out of order", () => {
    /** Promise requests are sent at once, so posts on one task can settle
     *  in any order: the log keeps each post's writes in its own place.
     *  A promise the fn returns ends the post when it settles, in no order;
     *  one given to c.suspend() with a step is answered in the post's turn. */
    test("the newer post settles, then the older fails: only the older's updater is taken back", async () => {
        const qty = c.task(1);
        const d1 = deferred(), d2 = deferred();
        const errs = [];
        root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            c.post((c) => { c.set(qty, (n) => n + 1); return d1.promise; });
            c.post((c) => { c.set(qty, (n) => n + 10); return d2.promise; });
        });
        expect(c.peek(qty)).toBe(12);
        d2.resolve();
        await settle();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([12, true]);
        d1.reject(new Error("offline"));
        await settle();
        expect([c.peek(qty), qty.is(Status.Loading), errs.length]).toEqual([11, false, 1]);
    });

    test("values: the newer fails first, the older's value shows, and is kept", async () => {
        const qty = c.task(1);
        const d1 = deferred(), d2 = deferred();
        root((c) => {
            c.recover(() => true);
            c.post((c) => { c.set(qty, 5); return d1.promise; });
            c.post((c) => { c.set(qty, 7); return d2.promise; });
        });
        expect(c.peek(qty)).toBe(7);
        d2.reject(new Error("offline"));
        await settle();
        expect(c.peek(qty)).toBe(5);
        d1.resolve();
        await settle();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([5, false]);
    });

    test("both fail, newer first: the value from before both", async () => {
        const qty = c.task(1);
        const d1 = deferred(), d2 = deferred();
        root((c) => {
            c.recover(() => true);
            c.post((c) => { c.set(qty, (n) => n * 2); return d1.promise; });
            c.post((c) => { c.set(qty, (n) => n + 3); return d2.promise; });
        });
        expect(c.peek(qty)).toBe(5);
        d2.reject(new Error("a"));
        await settle();
        expect(c.peek(qty)).toBe(2);
        d1.reject(new Error("b"));
        await settle();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([1, false]);
    });

    test("a plain updater between two posts is replayed on the new base when the first fails", () => {
        const t = c.task(1);
        const r = [];
        root((c) => {
            c.recover(() => true);
            c.post((c) => { c.set(t, (n) => n + 1); c.suspend((a, b) => { r.push([a, b]); }); });
            c.set(t, (n) => n * 2);
            c.post((c) => { c.set(t, (n) => n + 10); c.suspend((a, b) => { r.push([a, b]); }); });
        });
        expect(c.peek(t)).toBe(14);
        r[0][1](new Error("offline"));
        expect(c.peek(t)).toBe(12);
        r[1][0]();
        expect([c.peek(t), t.is(Status.Loading)]).toEqual([12, false]);
    });

    test("a batch in a post's step lands together, and its writes are taken back together", async () => {
        const t = c.task(1);
        const u = c.task(1);
        const seen = [];
        c.effect((c) => { seen.push([c.get(t), c.get(u)]); });
        const d = deferred();
        let fail;
        root((c) => {
            c.recover(() => true);
            c.post((c) => {
                c.suspend(d.promise, () => {
                    c.batch((c) => { c.set(t, 2); c.set(u, 2); });
                    c.suspend((resolve, reject) => { fail = reject; });
                });
            });
        });
        d.resolve();
        await settle();
        expect(seen).toEqual([[1, 1], [2, 2]]);
        fail(new Error("offline"));
        await settle();
        expect(seen[seen.length - 1]).toEqual([1, 1]);
    });

    test("a post made inside a post sends after it, and both writes stay in order", () => {
        const qty = c.task(1);
        const answers = [];
        c.post((c) => {
            c.set(qty, 2);
            c.post((c) => {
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
        const box = {};
        const seen = [];
        box.t = c.task((c) => {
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
        const d = deferred();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        /** Through an array: the single callback form is the next test. */
        const t2 = c.task((c) => { runs++; c.suspend([t1], (vs) => vs[0] + 1); });
        const seen = [];
        c.effect((c) => { seen.push([c.get(t2), c.loading(t2)]); });
        c.set(t2, 50);
        d.resolve(1);
        await settle();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
        expect(seen).toEqual([[void 0, true], [50, false]]);
    });

    test("the same with a callback suspend on the task", async () => {
        const d = deferred();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        const t2 = c.task((c) => { runs++; c.suspend(t1, (v) => v + 1); });
        c.effect((c) => { c.get(t2); });
        c.set(t2, 50);
        d.resolve(1);
        await settle();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
    });

    test("a post on a task that waits on another: it loads again once the post settles, and waits again", async () => {
        const d = deferred();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        const t2 = c.task((c) => { runs++; c.suspend(t1, (v) => v + 1); });
        c.effect((c) => { c.get(t2); });
        let answer;
        c.post((c) => { c.set(t2, 50); c.suspend((resolve) => { answer = resolve; }); });
        d.resolve(1);
        await settle();
        expect([c.peek(t2), runs]).toEqual([50, 1]);
        answer();
        await settle();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([2, 2, false]);
    });

    test("a post on a task parked at a step ends its run, drops the step, and it runs again after", async () => {
        const d = deferred();
        const fin = [];
        const ctrls = [];
        let runs = 0;
        let stepped = 0;
        const t = c.task((c) => {
            runs++;
            ctrls.push(c.controller());
            c.finalize(() => { fin.push(runs); });
            c.suspend(d.promise, (v) => { stepped++; return v; });
        });
        c.effect((c) => { c.get(t); });
        let answer;
        c.post((c) => { c.set(t, 5); c.suspend((resolve) => { answer = resolve; }); });
        expect([fin, c.peek(t), ctrls[0].signal.aborted]).toEqual([[1], 5, true]);
        d.resolve(9);
        await settle();
        expect([c.peek(t), stepped]).toEqual([5, 0]);
        answer();
        await settle();
        expect(runs).toBe(2);
    });
});

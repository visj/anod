import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Round 10, writable tasks, c.task(value) and posts: the post log under
 * out-of-order settles, posts over tasks that await tasks or run
 * generators, contexts that ended, and what a value task holds.
 */

const settle = async (n = 20) => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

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

        test("awaited by a task: a failed post resumes the waiter with the value from before the post", async () => {
            const v = c.task(1);
            const t2 = c.task(async (c) => (await c.suspend(v)) * 10);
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

describe("async posts and their request", () => {
    /** VERDICT: UNCLEAR. An async post that makes its request without
     *  awaiting it: if an older post holds the task, its request waits, the
     *  fn's promise resolves first, settlePost drops the waiting request
     *  ("A request that still waited is never sent"), and the post settles
     *  as a success: the guess (3) is the task's value for good though the
     *  server never got it. With no older post the same code sends it (see
     *  the pinned test below). Why it matters: whether a save reaches the
     *  server depends on what else is in flight, and nothing reports it.
     *  The guide says a fn that returns a promise ends with it, and that
     *  requests are "sent in order", not that one can be dropped. Options:
     *  keep the post open until its request is sent (or answered), or fail
     *  it. Root cause: settlePost nulls _send; endPost does not look at a
     *  request still waiting. Hot path? no.
     *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — settlePost drops a waiting request on
     *  purpose (its comment), and PostProto.suspend's request promise is meant "for the fn
     *  to await"; not awaiting it is off the documented path. The order-dependent outcome
     *  is worth a decision (fail, keep open, or document), but it is not a broken promise. */
    test("a request it never awaits is sent even when it waits behind an older post", async () => {
        const t = c.task(1);
        const sent = [];
        let answer;
        c.post((c) => {
            c.set(t, 2);
            c.suspend((resolve) => { sent.push("first"); answer = resolve; });
        });
        c.post(async (c) => {
            c.set(t, 3);
            c.suspend(() => { sent.push("second"); });
        });
        await settle();
        answer();
        await settle();
        expect(sent).toEqual(["first", "second"]);
    });

    describe("pinned (passing)", () => {
        test("a request it never awaits is sent when nothing is in front of it", async () => {
            const t = c.task(1);
            const sent = [];
            c.post(async (c) => {
                c.set(t, 3);
                c.suspend(() => { sent.push("only"); });
            });
            await settle();
            expect(sent).toEqual(["only"]);
        });
    });

    /** VERDICT: UNCLEAR. An async fn that calls c.suspend(request) and
     *  then throws before its first await: the request is sent, though the
     *  post has failed (its writes are taken back and the error is raised).
     *  A sync fn that does the same sends nothing (runPost marks it
     *  FLAG_ERROR, and sendPost skips it). Why: runPost sees only a promise,
     *  whose rejection arrives a microtask later, while sendPost runs at the
     *  end of the tick, inside the same drain. The guide: "A post's
     *  request is sent, and its failure handled, once every write of the
     *  tick that started it has landed": the failure was made in that tick.
     *  May be accepted as async semantics. Root cause: sendPost runs before
     *  the returned promise can be inspected. Hot path? no.
     *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — a sync throw in an async fn is a rejection
     *  a microtask later; sending only after it would delay every async post's request.
     *  Writes are rolled back and the error raised as documented; at most a doc note. */
    test("an async fn that throws after c.suspend() before its first await sends no request", async () => {
        const t = c.task(1);
        let sent = 0;
        const caught = [];
        root((c) => {
            c.recover((e) => { caught.push(e); return true; });
            c.post(async (c) => {
                c.set(t, 2);
                c.suspend(() => { sent++; });
                throw new Error("invalid");
            });
        });
        await settle();
        expect([c.peek(t), t.is(Status.Loading), caught.length]).toEqual([1, false, 1]);
        expect(sent).toBe(0);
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
     *  real; but the guide promises the B4 rule for node runs only. */
    test("a listener's write through a parked post's c lands at once, as through a parked node's", async () => {
        const t = c.task(1);
        let pc;
        c.post(async (c) => {
            pc = c;
            c.set(t, 2);
            await c.suspend(() => {});
        });
        await settle();
        pc.set(t, 3);
        const now = c.peek(t);
        await settle();
        expect(now).toBe(3);
    });
});

describe("failure routing", () => {
    /** VERDICT: DESIGN-QUESTION. A post made in an effect that is disposed
     *  before the post fails: the error skips the root above, which is alive
     *  and has a handler, and the flush throws it to the caller of reject().
     *  This is the intent stated in settlePost ("An owner disposed meanwhile
     *  has no handlers left, and no owner above it: the flush throws the
     *  error"), and the guide routes to "the owner that posted". But the
     *  guide also says a post outlives that owner ("Nothing re-runs or
     *  disposes it, not even the disposal of the owner that posted"), and a
     *  component that posts and then unmounts is the common case: its
     *  app-level handler never sees the failure. Option: route to the
     *  nearest live owner the poster had (keep the chain on the Post).
     *  Root cause: settlePost -> raise(node._owner) on a disposed owner.
     *  Hot path? no.
     *  SKEPTIC: NOT A BUG (design question stands) — settlePost's comment states this
     *  routing and the guide says a failed post goes to the owner that posted, else the
     *  flush throws; routing to a live ancestor is a feature request for the user. */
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
                c.spawn(async (c) => {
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
     *  in any order: the log keeps each post's writes in its own place. */
    test("the newer post settles, then the older fails: only the older's updater is taken back", async () => {
        const qty = c.task(1);
        const d1 = deferred(), d2 = deferred();
        const errs = [];
        root((c) => {
            c.recover((e) => { errs.push(e); return true; });
            c.post(async (c) => { c.set(qty, (n) => n + 1); await c.suspend(d1.promise); });
            c.post(async (c) => { c.set(qty, (n) => n + 10); await c.suspend(d2.promise); });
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
            c.post(async (c) => { c.set(qty, 5); await c.suspend(d1.promise); });
            c.post(async (c) => { c.set(qty, 7); await c.suspend(d2.promise); });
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
            c.post(async (c) => { c.set(qty, (n) => n * 2); await c.suspend(d1.promise); });
            c.post(async (c) => { c.set(qty, (n) => n + 3); await c.suspend(d2.promise); });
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

    test("a batch after an await in a post lands together, and its writes are taken back together", async () => {
        const t = c.task(1);
        const u = c.task(1);
        const seen = [];
        c.effect((c) => { seen.push([c.get(t), c.get(u)]); });
        const d = deferred();
        let fail;
        root((c) => {
            c.recover(() => true);
            c.post(async (c) => {
                await c.suspend(d.promise);
                c.batch((c) => { c.set(t, 2); c.set(u, 2); });
                await c.suspend((resolve, reject) => { fail = reject; });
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
    test("a task's continuation that writes the task itself: the write wins over its return, readers see it once", async () => {
        const d = deferred();
        const box = {};
        const seen = [];
        box.t = c.task(async (c) => {
            await c.suspend(d.promise);
            c.set(box.t, 5);
            return 7;
        });
        c.effect((c) => { seen.push([c.get(box.t), c.loading(box.t)]); });
        d.resolve();
        await settle();
        expect(seen).toEqual([[void 0, true], [5, false]]);
    });

    test("a plain write to a task that awaits another task: the other's later settle does not run or resume it", async () => {
        const d = deferred();
        const t1 = c.task(async (c) => await c.suspend(d.promise));
        let runs = 0;
        const t2 = c.task(async (c) => { runs++; return (await c.suspend(t1)) + 1; });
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
        const t1 = c.task(async (c) => await c.suspend(d.promise));
        let runs = 0;
        const t2 = c.task((c) => { runs++; c.suspend(t1, (v) => v + 1); });
        c.effect((c) => { c.get(t2); });
        c.set(t2, 50);
        d.resolve(1);
        await settle();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
    });

    test("a post on a task that awaits another: it loads again once the post settles, and awaits again", async () => {
        const d = deferred();
        const t1 = c.task(async (c) => await c.suspend(d.promise));
        let runs = 0;
        const t2 = c.task(async (c) => { runs++; return (await c.suspend(t1)) + 1; });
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

    test("a post on a generator task parked at a yield returns the generator, and it runs again after", async () => {
        const d = deferred();
        const fin = [];
        let runs = 0;
        const t = c.task(function* () {
            runs++;
            try {
                return yield d.promise;
            } finally {
                fin.push(runs);
            }
        });
        c.effect((c) => { c.get(t); });
        let answer;
        c.post((c) => { c.set(t, 5); c.suspend((resolve) => { answer = resolve; }); });
        expect([fin, c.peek(t)]).toEqual([[1], 5]);
        d.resolve(9);
        await settle();
        expect(c.peek(t)).toBe(5);
        answer();
        await settle();
        expect(runs).toBe(2);
    });

    test("a post on a streaming task after its first yield aborts it, drops the next yield, and opens it again after", async () => {
        let opened = 0;
        const steps = [];
        const ctrls = [];
        const t = c.task(async function* (c) {
            opened++;
            ctrls.push(c.controller());
            const step = deferred();
            steps.push(step);
            yield "feed " + opened;
            await step.promise;
            yield "late " + opened;
        }, "");
        c.effect((c) => { c.get(t); });
        await tick();
        expect(c.peek(t)).toBe("feed 1");
        let answer;
        c.post((c) => { c.set(t, "guess"); c.suspend((resolve) => { answer = resolve; }); });
        expect(ctrls[0].signal.aborted).toBe(true);
        steps[0].resolve();
        await tick();
        expect(c.peek(t)).toBe("guess");
        answer();
        await tick();
        expect([c.peek(t), opened]).toEqual(["feed 2", 2]);
    });
});

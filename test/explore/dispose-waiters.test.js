import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";
import { Defect } from "#anod-internal";

/**
 * Disposal and the nodes waiting on a task.
 *
 * These tests pin down what happens to a node that waits on a task
 * when the task is disposed, and what happens when the waiting node
 * is itself disposed while anod is delivering a result to it.
 *
 * ─── Background: how a node waits on a task ─────────────────────────
 *
 * A task that is still loading keeps a waiter list, three entries per
 * waiter:
 *
 *     task._chan._waiters = [ node, resolve, reject,  node, resolve, reject, ... ]
 *
 * There are three kinds of waiter, which differ in what `resolve` and
 * `reject` are:
 *
 *   1. Promise waiter: `await c.suspend(task)`. anod creates a Promise
 *      and stores its resolve/reject functions. Calling them only
 *      queues the async function's continuation as a microtask, so
 *      the code after the `await` runs later, once the current
 *      synchronous work has finished.
 *
 *   2. Array waiter: `await c.suspend([a, b])`. One Promise for the
 *      whole array. The stored function is an internal re-scan
 *      ("step") that runs synchronously, walks the array again, and
 *      resolves the Promise once every member has settled. While the
 *      walk is in progress the node carries FLAG_BLOCKED.
 *
 *   3. Callback waiter: `c.suspend(task, onResolve, onReject)`. The
 *      user's own functions are stored, and the node carries
 *      FLAG_RELAY. They run synchronously, and the node then settles
 *      with what they return ("relay").
 *
 * ─── Background: what delivers to the waiters ───────────────────────
 *
 * Two things walk a task's waiter list and call the stored functions:
 *
 *   - The task settles (settleNotify). The list is detached from the
 *     task first, then:
 *       pass 1-2  every waiter is subscribed to the task, and its link
 *                 back to the task is cleared,
 *       pass 3    the task's other subscribers are marked stale,
 *       pass 4    the stored functions are called, one waiter at a time.
 *
 *   - The task is disposed (rejectWaiters, from ComputeProto._dispose).
 *     The list is detached and every link back to the task cleared.
 *     Then every waiter's `reject` gets one shared PANIC Defect,
 *     "Awaited task was disposed".
 *     If the disposal is part of a teardown (inside a flush, or inside
 *     teardown()), the rejections are not called yet: they go into a
 *     queue (the write queue), which drains once the teardown has finished.
 *
 * Whoever calls a stored function first checks the waiter: a disposed
 * waiter is skipped. A shielded one (c.shield(true) promises to run to the
 * end) is not disposed until its activation ends. An await on a task also re-checks when it resumes, a
 * microtask later, as an await on a promise always did.
 *
 * ─── Background: how disposal is scheduled ──────────────────────────
 *
 *   - `x.dispose()` queues x. If anod is idle, the queue drains at
 *     once, inside the call. If anod is already flushing or draining
 *     (inside another dispose, for example), x waits for that drain.
 *   - An owner disposes its children in reverse creation order: the
 *     last node created is disposed first (clearOwned pops `_owned`).
 *   - An owner's recover handlers stay live until all its children
 *     are disposed (clearOwned clears `_recover` at the end).
 *   - A node whose error no handler of its own keeps is disposed on
 *     the spot by internal code, not queued.
 *
 * ─── The rules these tests check ────────────────────────────────────
 *
 *   A. A disposed node never resumes, for every waiter kind. A locked
 *      node counts as not disposed until its activation finishes.
 *   B. Nothing a waiter's callback does can corrupt the walk over the
 *      waiter list: links are cleared before anything is called.
 *   C. A task disposed in a teardown rejects its waiters after the
 *      teardown, so the outcome does not depend on creation order, and
 *      only waiters that survive the teardown are told.
 *   D. The error a disposed task or resource hands its waiters is a
 *      Defect of type PANIC, created once per disposal and shared by
 *      every waiter, so await and onReject see the same value.
 */

/** Resolves after `ms` milliseconds: long enough for every pending
 *  microtask (every queued `await` continuation) to have run. */
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A promise that never settles. A task suspended on it loads forever. */
const never = () => new Promise(() => { });

/**
 * Builds, in root r, a spawn that waits on a task that loads forever.
 * `body(cx, task, me)` is the spawn's waiting code; `me()` returns the
 * spawn itself, so the body can check whether it has been disposed.
 *
 * The point of the helper is to control creation order, which decides
 * which of the two the owner disposes first:
 *
 *   taskFirst = true:   _owned = [task, spawn]
 *                       teardown disposes the spawn first, then the task
 *
 *   taskFirst = false:  _owned = [spawn, task]
 *                       teardown disposes the task first, then the spawn
 *
 * With taskFirst false the spawn must exist before the task, yet still
 * wait on it. So its first run only reads `go` (the task does not
 * exist yet) and returns. Creating the task and writing `go` re-runs
 * the spawn, and that run calls `body`.
 */
function waitOnTask(r, taskFirst, body) {
    let task = null;
    let spawn = null;
    const go = signal(0);
    if (taskFirst) {
        task = r.task((cx) => cx.suspend(never()));
    }
    spawn = r.spawn((cx) => {
        cx.get(go);
        if (task !== null) {
            return body(cx, task, () => spawn);
        }
    });
    if (!taskFirst) {
        task = r.task((cx) => cx.suspend(never()));
        c.set(go, 1);
    }
    return { task, spawn };
}

describe("an owner's teardown and the waiters inside it", () => {
    /**
     * Rule C. Creation order does not change what a waiter sees when
     * its owner is torn down.
     *
     * The setup is the same in both rounds: one root owns a task that
     * loads forever and a spawn that awaits it inside try/catch. Only
     * the creation order differs.
     *
     * Round 1, task created first (_owned = [task, spawn]):
     *
     *     r.dispose()
     *       └─ dispose spawn          ← last created, goes first
     *            removes its waiter entry from the task's list
     *       └─ dispose task
     *            waiter list is empty: nothing to reject
     *     → seen = []
     *
     * Round 2, task created second (_owned = [spawn, task]):
     *
     *     r.dispose()                 (drains inside a flush)
     *       └─ dispose task           ← last created, goes first
     *            rejectWaiters: the spawn's reject goes on the write queue
     *       └─ dispose spawn
     *       teardown finished → drain the write queue:
     *            the spawn is disposed → skipped
     *     → seen = []
     *
     * Before rule C, round 2 called the spawn's reject inside the task's
     * disposal, while the spawn was still alive. A microtask later its
     * catch block ran on a disposed spawn:
     *     seen = ["catch ran (spawn disposed: true)"]
     */
    test("a waiter sees the same thing whatever the creation order", async () => {
        const observed = {};
        for (const taskFirst of [true, false]) {
            const seen = [];
            const r = root((r) => {
                waitOnTask(r, taskFirst, async (cx, task, me) => {
                    try {
                        await cx.suspend(task);
                        seen.push("resumed");
                    } catch (err) {
                        seen.push("catch ran (spawn disposed: " + me().is(Status.Disposed) + ")");
                    }
                });
            });
            /** Let the spawn reach its await. */
            await wait();
            c.dispose(r);
            /** Let any queued continuation run. */
            await wait();
            observed[taskFirst ? "task created first" : "task created second"] = seen;
        }
        expect(observed).toEqual({ "task created first": [], "task created second": [] });
    });

    /**
     * Rule A. A task await does not resume on a node its owner's
     * teardown disposed.
     *
     * This is round 2 of the previous test, checked on its own. Two
     * things now stop the continuation:
     *
     *     r.dispose()
     *       └─ dispose task → reject queued on the write queue
     *       └─ dispose spawn
     *       drain the write queue → the spawn is disposed → skipped (rule A)
     *
     * Even if the reject had been called, the await would not resume:
     * `c.suspend(task)` now returns `promise.then(guard)`, like
     * `c.suspend(promise)` always did. The guard runs when the await
     * would resume. If the node was disposed or re-run by then, it
     * returns REGRET, a thenable whose `then` never calls back.
     *
     * Before, the reject ran during the teardown, and a microtask later
     * the spawn's catch block ran on a dead node:
     *     { catchRan: true, spawnDisposed: true }
     */
    test("a task-path await does not resume on a disposed node", async () => {
        const seen = [];
        const r = root((r) => {
            waitOnTask(r, false, async (cx, task, me) => {
                try {
                    await cx.suspend(task);
                } catch (err) {
                    seen.push({ catchRan: true, spawnDisposed: me().is(Status.Disposed) });
                }
            });
        });
        await wait();
        c.dispose(r);
        await wait();
        expect(seen).toEqual([]);
    });

    /**
     * Rule C. onReject does not run in the middle of its owner's
     * teardown.
     *
     * This is the callback form of the previous test. A callback waiter
     * has no microtask in between: its functions run synchronously when
     * they are delivered, so only the timing of the delivery protects it.
     *
     *     r.dispose()
     *       └─ dispose task → the spawn's onReject queued on the write queue
     *       └─ dispose spawn
     *       drain the write queue → the spawn is disposed → skipped
     *     → seen = []
     *
     * Before, the task's disposal called the relay at once: onReject
     * ran inside r.dispose(), while the spawn was still alive, halfway
     * through tearing down its own owner:
     *     { onRejectRan: true, spawnDisposed: false }
     */
    test("onReject does not run in the middle of its owner's teardown", async () => {
        const seen = [];
        const r = root((r) => {
            waitOnTask(r, false, (cx, task, me) => {
                cx.suspend(task, () => { }, (err) => {
                    seen.push({ onRejectRan: true, spawnDisposed: me().is(Status.Disposed), error: err.error.message });
                });
            });
        });
        await wait();
        c.dispose(r);
        await wait();
        expect(seen).toEqual([]);
    });

    /**
     * Rule C. A root's recover is not asked about an error its own
     * teardown created.
     *
     * A callback waiter without onReject fails its node, as a throwing
     * await would, and the error travels up the owner chain. During a
     * teardown that chain is being torn down: r's handlers stay live
     * until all its children are gone.
     *
     *     r.dispose()
     *       └─ dispose task → the spawn's (missing) onReject queued
     *       └─ dispose spawn
     *       drain the write queue → the spawn is disposed → skipped
     *     → no handler runs, nothing is thrown
     *
     * Before, the rejection ran during the task's disposal:
     *     relay → no onReject → spawn._error(...) → r's recover asked
     *       → "root recover: Awaited task was disposed"
     *     the owner handled it, so the spawn was disposed on the spot,
     *     inside the waiter loop, which then read its cleared channel
     *       → "root.dispose() threw: TypeError: ..."
     */
    test("a root's recover is not asked about its own teardown", async () => {
        const seen = [];
        const r = root((r) => {
            r.recover((err) => {
                seen.push("root recover: " + err.error.message);
                return true;
            });
            waitOnTask(r, false, (cx, task) => {
                cx.suspend(task, () => { });
            });
        });
        await wait();
        try {
            c.dispose(r);
        } catch (err) {
            seen.push("root.dispose() threw: " + (err instanceof Defect ? err.error : err));
        }
        await wait();
        expect(seen).toEqual([]);
    });

    /**
     * Fixed (rule B). root.dispose() threw a TypeError when a callback
     * waiter's error disposed it inside the waiter loop.
     *
     * The spawn's own recover declines (returns false), so the error
     * goes to the root, which handles it. Either way the spawn does not
     * keep the error, so it is disposed. The old loop did, per waiter:
     *
     *       1. deliver → relay → spawn._error(...)
     *            spawn recover: false → root recover: true
     *            → spawn disposed on the spot, spawn._chan = null
     *       2. clear the spawn's link back to the task
     *            reads spawn._chan._res1 → TypeError
     *
     * The loop called the waiter first and cleaned up its link second.
     * Now every link is cleared before anything is called (rule B). In
     * this test rule C also applies: the rejection waits for the end of
     * the teardown, where the disposed spawn is skipped.
     */
    test("root.dispose() does not throw when a callback waiter's recover declines", async () => {
        const r = root((r) => {
            r.recover(() => true);
            waitOnTask(r, false, (cx, task) => {
                cx.recover(() => false);
                cx.suspend(task, () => { });
            });
        });
        await wait();
        let thrown = null;
        try {
            c.dispose(r);
        } catch (err) {
            thrown = err;
        }
        expect(thrown).toBe(null);
    });

    /**
     * Rule A, shielded nodes. A shielded waiter is still rejected, and its
     * activation runs to the end.
     *
     * c.shield(true) (D10) promises that the activation completes. Its
     * owner's disposal waits for it, so the spawn is not disposed yet
     * and counts as alive. The task lives in another root, so its
     * disposal goes ahead.
     *
     *     spawnRoot.dispose() → waits for the shield
     *     taskRoot.dispose()
     *       └─ dispose task → reject delivered: the spawn is alive
     *     ── microtask ──
     *     the await throws, the catch runs, the body finishes
     *     the activation settles → the shield releases, and the
     *     disposal that waited runs now, with the cleanup
     *
     * Expected order: catch, body finished, cleanup.
     */
    test("a shielded waiter is rejected, finishes its activation, then is disposed", async () => {
        const seen = [];
        let task;
        let spawn;
        const taskRoot = root((r) => {
            task = r.task((cx) => cx.suspend(never()));
        });
        const spawnRoot = root((r) => {
            spawn = r.spawn(async (cx) => {
                cx.shield(true);
                cx.cleanup(() => seen.push("cleanup"));
                try {
                    await cx.suspend(task);
                } catch (err) {
                    seen.push("catch: " + err.error.message);
                }
                seen.push("body finished");
            });
        });
        await wait();
        c.dispose(spawnRoot);
        expect(spawn.is(Status.Disposed)).toBe(false);
        c.dispose(taskRoot);
        await wait();
        expect(seen).toEqual(["catch: Awaited task was disposed", "body finished", "cleanup"]);
        expect(spawn.is(Status.Disposed)).toBe(true);
    });

    /**
     * The same with the task in the spawn's own root. The root's
     * disposal waits for the shield, so the task stays alive and the
     * spawn is never rejected: an accepted deadlock (D10). dispose(true)
     * ends it: the continuation is dropped, and the cleanup runs.
     */
    test("a shielded waiter on a task in its own root holds the disposal until dispose(true)", async () => {
        const seen = [];
        let spawn;
        let task;
        const r = root((r) => {
            ({ spawn, task } = waitOnTask(r, false, async (cx, task) => {
                cx.shield(true);
                cx.cleanup(() => seen.push("cleanup"));
                try {
                    await cx.suspend(task);
                } catch (err) {
                    seen.push("catch");
                }
                seen.push("body finished");
            }));
        });
        await wait();
        c.dispose(r);
        await wait();
        expect(seen).toEqual([]);
        expect(task.is(Status.Disposed)).toBe(false);
        c.dispose(r, true);
        await wait();
        expect(seen).toEqual(["cleanup"]);
        expect(spawn.is(Status.Disposed)).toBe(true);
        expect(task.is(Status.Disposed)).toBe(true);
    });

    /**
     * Rule C, waiters outside the teardown. A waiter that survives the
     * teardown is told, once the teardown has finished.
     *
     * The task lives in its own root, next to a sentinel compute created
     * before it. Owners dispose in reverse order, so the sentinel is the
     * last node the teardown disposes: once it is disposed, the teardown
     * is complete. Two spawns in another root wait on the task.
     *
     *     taskRoot.dispose()
     *       └─ dispose task → both rejections queued
     *       └─ dispose sentinel        ← teardown complete
     *       drain the write queue:
     *         callback spawn → onReject runs now (sentinel disposed)
     *         promise spawn  → reject called, the catch runs later
     *     taskRoot.dispose() returns
     *     ── microtask ──
     *     promise spawn's catch runs (sentinel disposed)
     */
    test("a waiter outside the teardown is rejected once the teardown has finished", async () => {
        const seen = [];
        let taskRoot;
        let sentinel;
        let task;
        const r = root((r) => {
            taskRoot = root((rt) => {
                sentinel = rt.compute(() => 1);
                task = rt.task((cx) => cx.suspend(never()));
            });
            r.spawn((cx) => cx.suspend(task, () => { }, () => {
                seen.push("onReject, teardown finished: " + sentinel.is(Status.Disposed));
            }));
            r.spawn(async (cx) => {
                try {
                    await cx.suspend(task);
                } catch (err) {
                    seen.push("catch, teardown finished: " + sentinel.is(Status.Disposed));
                }
            });
        });
        c.dispose(taskRoot);
        seen.push("dispose returned");
        await wait();
        expect(seen).toEqual([
            "onReject, teardown finished: true",
            "dispose returned",
            "catch, teardown finished: true",
        ]);
        c.dispose(r);
    });
});

describe("a waiter disposed while a settle delivers to it", () => {
    /**
     * Builds the graph the next tests share:
     *
     *     root r
     *       task    loads until resolve() is called
     *       waiter 1  first(cx, task, other): waits on task
     *     root other
     *       waiter 2  second(cx, task): waits on task
     *
     * Both waiters register on the task, in creation order:
     *
     *     task._waiters = [ waiter1, ..., waiter2, ... ]
     *
     * So when the task settles, waiter 1's callback runs before
     * waiter 2's, and waiter 1 can dispose waiter 2 in between. The
     * test calls resolve() from plain test code, while anod is idle,
     * so a dispose() made from waiter 1's callback runs at once.
     */
    function twoWaiters(first, second) {
        let resolveTask;
        let task;
        let other;
        const r = root((r) => {
            task = r.task((cx) => cx.suspend((resolve) => {
                resolveTask = resolve;
            }));
            r.spawn((cx) => first(cx, task, () => other));
            other = root((r2) => {
                r2.spawn((cx) => second(cx, task));
            });
        });
        return { r, resolve: (v) => resolveTask(v) };
    }

    /**
     * Fixed (rule A). A callback waiter disposed by an earlier waiter
     * had its onResolve called anyway.
     *
     *     resolve(1)
     *       task settles; its waiter list is detached:
     *         [ waiter1, waiter2 ]
     *       pass 4, waiter 1 (FLAG_RELAY) → relay → onResolve:
     *         other().dispose()   ← queued: a settle delivers as a
     *           transaction, as batch() does (2026-11-19), so a
     *           callback's writes and disposals drain once it returns
     *       pass 4, waiter 2: not disposed yet → onResolve(1)
     *       the drain disposes waiter 2
     *     → seen = [1], and waiter 2 is disposed
     *
     * Before 2026-11-19 the callback ran at idle, so the dispose ran at
     * once and waiter 2 was skipped (seen = []).
     *
     * Before, the loop did not check: with FLAG_RELAY gone, waiter 2
     * looked like a plain function waiter, and its onResolve(1) was
     * called on a disposed spawn (seen = [1]).
     */
    test("a callback waiter disposed by an earlier waiter's callback is disposed once the settle has delivered", async () => {
        const seen = [];
        let second;
        const { r, resolve } = twoWaiters(
            (cx, task, other) => cx.suspend(task, () => {
                second = other();
                c.dispose(second);
            }),
            (cx, task) => cx.suspend(task, (v) => seen.push(v))
        );
        resolve(1);
        await wait();
        expect(seen).toEqual([1]);
        expect(second.is(Status.Disposed)).toBe(true);
        c.dispose(r);
    });

    /**
     * Fixed (rule A). As above, but the task fails and waiter 2 has no
     * onReject.
     *
     *     rejectTask("bad")
     *       task fails; pass 4 walks [ waiter1, waiter2 ] with the error
     *       waiter 1 → relay → its onReject disposes `other` (now)
     *       waiter 2 → disposed → skipped
     *
     * Before, waiter 2 was treated as a plain function waiter and its
     * stored reject was called. It never gave an onReject, so the stored
     * value was null: "TypeError: fn is not a function", thrown out of
     * the task's settle, out of rejectTask(), into this test.
     *
     * The recover handlers keep the errors anod is supposed to deliver
     * from leaking out of the spawns, so that anything that escapes
     * rejectTask() is the bug. Expected: nothing is thrown.
     */
    test("a callback waiter without onReject, disposed during a failing settle, is skipped", async () => {
        let rejectTask;
        let other;
        let thrown = null;
        const r = root((r) => {
            const task = r.task((cx) => cx.suspend((resolve, reject) => {
                rejectTask = reject;
            }));
            r.spawn((cx) => {
                cx.recover(() => true);
                cx.suspend(task, () => { }, () => c.dispose(other));
            });
            other = root((r2) => {
                r2.spawn((cx) => {
                    cx.recover(() => true);
                    cx.suspend(task, () => { });
                });
            });
        });
        try {
            rejectTask("bad");
        } catch (err) {
            thrown = err;
        }
        await wait();
        expect(thrown).toBe(null);
        c.dispose(r);
    });

    /**
     * Rule A. A promise waiter disposed by an earlier waiter does not
     * resume.
     *
     *     resolveTask(1)
     *       pass 4 walks [ waiter1, spawn2 ]
     *       waiter 1 → relay → onResolve disposes `other` (now),
     *         spawn2 included
     *       spawn2 → disposed → skipped: its resolve is never called
     *     → seen = []
     *
     * Before, spawn2's resolve(1) was called, and a microtask later its
     * await returned 1 on a disposed spawn:
     *     { resumed: 1, spawnDisposed: true }
     */
    test("a promise waiter disposed by an earlier waiter does not resume", async () => {
        const seen = [];
        let spawn2;
        let resolveTask;
        let other;
        const r = root((r) => {
            const task = r.task((cx) => cx.suspend((resolve) => {
                resolveTask = resolve;
            }));
            r.spawn((cx) => cx.suspend(task, () => c.dispose(other)));
            other = root((r2) => {
                spawn2 = r2.spawn(async (cx) => {
                    const v = await cx.suspend(task);
                    seen.push({ resumed: v, spawnDisposed: spawn2.is(Status.Disposed) });
                });
            });
        });
        resolveTask(1);
        await wait();
        expect(seen).toEqual([]);
        c.dispose(r);
    });

    /**
     * Rule A. An array waiter disposed by an earlier waiter does not
     * resume, and is not subscribed to the task again.
     *
     * spawn2 awaits [task]. While the task loads, its waiter entry holds
     * the internal re-scan:
     *
     *     task._waiters = [ waiter1, onResolve, null,  spawn2, step, step ]
     *
     *     resolveTask(1)
     *       pass 4, waiter 1 → onResolve disposes `other` (now)
     *       pass 4, spawn2 → disposed → skipped: the re-scan never runs
     *     → seen = []
     *
     * Before, step(1) ran the re-scan for the disposed node: it found
     * every member settled, subscribed spawn2 to the task again (a dead
     * node in the task's subscriber list), and resolved the Promise, so
     * the await returned [1] on a disposed spawn.
     */
    test("an array waiter disposed by an earlier waiter does not resume", async () => {
        const seen = [];
        let spawn2;
        let resolveTask;
        let other;
        const r = root((r) => {
            const task = r.task((cx) => cx.suspend((resolve) => {
                resolveTask = resolve;
            }));
            r.spawn((cx) => cx.suspend(task, () => c.dispose(other)));
            other = root((r2) => {
                spawn2 = r2.spawn(async (cx) => {
                    const [v] = await cx.suspend([task]);
                    seen.push({ resumed: v, spawnDisposed: spawn2.is(Status.Disposed) });
                });
            });
        });
        resolveTask(1);
        await wait();
        expect(seen).toEqual([]);
        c.dispose(r);
    });

    /**
     * Rule A, the guard at resume. A waiter disposed after its result
     * was delivered, but before its await resumed, does not resume.
     *
     * The order of the waiters is swapped compared to the tests above:
     * spawn2 is created first, so it is delivered to first, and only
     * then disposed by the callback waiter after it.
     *
     *     task._waiters = [ spawn2, waiter1 ]
     *
     *     resolveTask(1)
     *       pass 4, spawn2 → alive → its resolve(1) is called, which
     *         only queues the continuation
     *       pass 4, waiter 1 → onResolve disposes `other` (now),
     *         spawn2 included
     *     ── microtask ──
     *     the guard on spawn2's await runs: spawn2 is disposed → REGRET,
     *     so the await never resumes
     *     → seen = []
     *
     * The skip at delivery cannot catch this, since spawn2 was alive
     * then. Both the task form and the array form are checked.
     */
    test("a waiter disposed after its result was delivered does not resume", async () => {
        const observed = {};
        for (const form of ["task", "array"]) {
            const seen = [];
            let resolveTask;
            let other;
            let spawn2;
            const r = root((r) => {
                const task = r.task((cx) => cx.suspend((resolve) => {
                    resolveTask = resolve;
                }));
                other = root((r2) => {
                    spawn2 = r2.spawn(async (cx) => {
                        const v = form === "task"
                            ? await cx.suspend(task)
                            : (await cx.suspend([task]))[0];
                        seen.push({ resumed: v, spawnDisposed: spawn2.is(Status.Disposed) });
                    });
                });
                r.spawn((cx) => cx.suspend(task, () => c.dispose(other)));
            });
            resolveTask(1);
            await wait();
            observed[form] = seen;
            c.dispose(r);
        }
        expect(observed).toEqual({ task: [], array: [] });
    });

    /**
     * Fixed: an array waiter resumes once, with a consistent snapshot,
     * even when settling its members disposes another waiter.
     *
     * The graph:
     *
     *     task   loads until resolveTask(1)
     *     dep    = r.task(task, v => v), a bound task. It already ran
     *            once with undefined, while task had no value. When it
     *            runs with 1, it disposes `other`.
     *     w1     awaits [task, dep]   (array waiter, blocked on task)
     *     w2     in `other`, awaits task
     *     w3     awaits task
     *
     *     task._waiters = [ w1, w2, w3 ]
     *
     * Today (waiters resume in pass 4, after pass 3 marked dep stale):
     *
     *     resolveTask(1)
     *       pass 3: dep is marked stale
     *       pass 4, w1 → step re-scans [task, dep]:
     *         task = 1. dep is stale, so it is refreshed: dep runs with
     *         1, disposes `other` (w2), returns 1
     *         → snapshot [1, 1], w1's Promise resolves
     *       pass 4, w2 → disposed → skipped (rule A)
     *       pass 4, w3 → resolved
     *     ── microtasks ──
     *     w1 resumes once, with [1, 1]. w3 resumes once.
     *
     * Before the reorder, waiters resumed in pass 2, before dep was
     * marked stale:
     *
     *       pass 2, w1 → step re-scans: dep still looks settled, with
     *         its old value → snapshot [1, undefined], w1 resolves
     *       pass 3: dep stale → dep re-runs with 1 → w1, now subscribed
     *         to dep, re-runs → resolves again with [1, 1]
     *     → w1 ran twice, the first time with values that never
     *       existed together.
     */
    test("an array waiter resumes once with a consistent snapshot when a member's update disposes another waiter", async () => {
        const seen = [];
        let resolveTask;
        let other;
        const r = root((r) => {
            const task = r.task((cx) => cx.suspend((resolve) => {
                resolveTask = resolve;
            }));
            const dep = r.task(task, (v) => {
                if (v === 1) {
                    c.dispose(other);
                }
                return v;
            });
            r.spawn(async (cx) => {
                const values = await cx.suspend([task, dep]);
                seen.push(["w1", values]);
            });
            other = root((r2) => {
                r2.spawn(async (cx) => {
                    await cx.suspend(task);
                });
            });
            r.spawn(async (cx) => {
                await cx.suspend(task);
                seen.push(["w3"]);
            });
        });
        resolveTask(1);
        await wait();
        expect(seen.filter((s) => s[0] === "w1")).toEqual([["w1", [1, 1]]]);
        expect(seen.filter((s) => s[0] === "w3").length).toBe(1);
        c.dispose(r);
    });
});

describe("a waiter that fails while a task's disposal delivers to it", () => {
    /**
     * Fixed (rule B). When one waiter was disposed by its own error
     * during a task's disposal, the waiters after it were never told.
     *
     * Three spawns in root r wait on a task that lives in another root:
     *
     *     task._waiters = [ w1, w2, w3 ]
     *
     *     w1: callback waiter, no onReject, its recover declines
     *     w2, w3: callback waiters with onReject
     *     r's recover handles everything
     *
     * Now (rules B and C):
     *
     *     taskRoot.dispose()
     *       └─ dispose task → rejectWaiters: list detached, every link
     *          cleared, all three rejections queued
     *       teardown finished → drain the write queue:
     *            w1 → relay → no onReject → w1._error(...)
     *                 w1 declines, r handles → w1 is disposed (its own
     *                 teardown; nothing is left pointing at it)
     *            w2 → onReject
     *            w3 → onReject
     *     → dispose returns, calls = ["w2", "w3"]
     *
     * Before, the loop delivered to w1 first and cleared its link
     * second. w1's disposal had set w1._chan = null, so clearing the
     * link threw a TypeError, the loop stopped, and w2 and w3 were never
     * told: they stayed loading forever, and taskRoot.dispose() threw.
     *
     * (A dispose() called from inside a callback would not show this:
     * while anod drains a dispose, a dispose() is queued and runs after
     * the loop. Only the internal, on-the-spot disposal of a failing
     * node happened mid-loop.)
     */
    test("one waiter failing does not stop the others from being told", async () => {
        const calls = [];
        let thrown = null;
        let taskRoot;
        let task;
        const r = root((r) => {
            r.recover(() => true);
            taskRoot = root((rt) => {
                task = rt.task((cx) => cx.suspend(never()));
            });
            r.spawn((cx) => {
                cx.recover(() => false);
                cx.suspend(task, () => { });
            });
            r.spawn((cx) => cx.suspend(task, () => { }, () => calls.push("w2")));
            r.spawn((cx) => cx.suspend(task, () => { }, () => calls.push("w3")));
        });
        try {
            c.dispose(taskRoot);
        } catch (err) {
            thrown = err;
        }
        await wait();
        expect(thrown).toBe(null);
        expect(calls.sort()).toEqual(["w2", "w3"]);
        c.dispose(r);
    });
});

describe("the error a disposed task hands its waiters", () => {
    /**
     * Decision D. What error does a waiter get when the task it waits on
     * is disposed?
     *
     * This is the intended case: the task lives in its own root and is
     * disposed on purpose, while two live spawns in another root wait
     * on it.
     *
     *     taskRoot.dispose()
     *       └─ dispose task → rejectWaiters, with one error for all:
     *          new Defect(new Error("Awaited task was disposed"), PANIC)
     *            spawn 1 (promise waiter): reject(defect), queued
     *            spawn 2 (callback waiter): relay → onReject(defect) now
     *     ── microtask ──
     *     spawn 1's catch receives the same Defect
     *
     * Why a PANIC Defect:
     *   - Nothing threw, so it is not FATAL (an unexpected crash). The
     *     task's owner ended its lifetime, which is a normal event.
     *   - It is not REFUSE either: REFUSE is a task's answer, and a
     *     disposed task never answers.
     *   - PANIC is a deliberate abort that unwinds the body, which is
     *     what the waiter has to do. Like an AbortError from fetch, it
     *     is an expected error that callers can check for:
     *         err instanceof Defect && err.type === PANIC
     *
     * Created as a Defect, so await and onReject see the identical
     * value: the relay's defect() passes a Defect through untouched.
     *
     * Before: await got a plain Error, outside the Defect model, while
     * onReject got a FATAL Defect that the relay had wrapped around it.
     */
    test("a disposed task rejects every waiter with the same PANIC Defect", async () => {
        const seen = [];
        let taskRoot;
        let task;
        const r = root((r) => {
            taskRoot = root((rt) => {
                task = rt.task((cx) => cx.suspend(never()));
            });
            r.spawn(async (cx) => {
                try {
                    await cx.suspend(task);
                } catch (err) {
                    seen.push(err);
                }
            });
            r.spawn((cx) => cx.suspend(task, () => { }, (err) => {
                seen.push(err);
            }));
        });
        c.dispose(taskRoot);
        await wait();
        expect(seen.length).toBe(2);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[0]).toBeInstanceOf(Defect);
        expect(seen[0].type).toBe(Defect.Panic);
        expect(seen[0].error.message).toBe("Awaited task was disposed");
        c.dispose(r);
    });

    /**
     * Decision D, unhandled. A waiter that does not catch the disposal
     * error settles with it, as with any other panic it does not catch.
     *
     *     taskRoot.dispose()
     *       └─ dispose task → reject the waiting task (queued)
     *     ── microtask ──
     *     the await throws the Defect, nothing catches it
     *     → the waiting task settles in error, with that Defect as its
     *       value, type PANIC (not rewrapped as FATAL)
     */
    test("a waiter that does not catch it settles with the PANIC Defect", async () => {
        let taskRoot;
        let task;
        let waiter;
        const r = root((r) => {
            taskRoot = root((rt) => {
                task = rt.task((cx) => cx.suspend(never()));
            });
            waiter = r.task(async (cx) => await cx.suspend(task));
        });
        c.dispose(taskRoot);
        await wait();
        expect(waiter.is(Status.Error)).toBe(true);
        expect(c.peek(waiter)).toBeInstanceOf(Defect);
        expect(c.peek(waiter).type).toBe(Defect.Panic);
        expect(c.peek(waiter).error.message).toBe("Awaited task was disposed");
        c.dispose(r);
    });
});

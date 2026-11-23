import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, root, batch, PANIC, DEFER, STABLE, EAGER, DISPOSED, LOADING, ERROR, c } from "#anod";

/**
 * Round 7 break-it suite: async nodes (tasks, spawns, async computes
 * and effects) in ordinary app code: fetch-then-render, searches re-run
 * on each keystroke, loading states, cancellation, shields, streams,
 * and the guarded promise c.suspend(x) always returns.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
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

/** A fake fetch: each call is a deferred, kept in `calls`, aborted with its signal. */
function fakeApi() {
    const calls = [];
    const api = function (arg, signal) {
        const d = deferred();
        const call = { arg, signal, resolve: d.resolve, reject: d.reject, aborted: false };
        if (signal) {
            signal.addEventListener("abort", () => {
                call.aborted = true;
            });
        }
        calls.push(call);
        return d.promise;
    };
    api.calls = calls;
    api.last = () => calls[calls.length - 1];
    return api;
}

/** The message of a Defect's error, or of an Error. */
function msg(err) {
    if (err === null || err === void 0) {
        return err;
    }
    const e = err.error !== void 0 ? err.error : err;
    return e instanceof Error ? e.message : e;
}

describe("search as you type", () => {
    test("a spawn re-run on every keystroke renders only the last query's result, and aborts the others", async () => {
        /** README Spawn: "When a spawn re-runs, any in-flight async work from the previous run is silently dropped"; c.controller(): aborted on re-run. */
        const api = fakeApi();
        const query = signal("a");
        const rendered = [];
        let s;
        const r = root((r) => {
            s = r.spawn(async (c) => {
                const q = c.val(query);
                const res = await c.suspend(api(q, c.controller().signal));
                rendered.push(res);
            });
        });
        c.set(query, "ab");
        c.set(query, "abc");
        expect(api.calls.map((x) => x.arg)).toEqual(["a", "ab", "abc"]);
        expect(api.calls.map((x) => x.aborted)).toEqual([true, true, false]);
        api.calls[2].resolve("R:abc");
        api.calls[0].resolve("R:a");
        api.calls[1].resolve("R:ab");
        await settle();
        expect(rendered).toEqual(["R:abc"]);
        expect(s.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a task derived from the query, shown with c.pending(), shows loading once per burst and only the last result", async () => {
        /** README Task: "Readers of a task run when it starts loading again ... A task that re-runs while it is still loading doesn't tell them twice." */
        const api = fakeApi();
        const query = signal("a");
        const log = [];
        let results;
        const r = root((r) => {
            results = r.task(query, async (q, c) => await c.suspend(api(q, c.controller().signal)), "none");
            r.effect((c) => {
                log.push(c.pending(results) ? "loading:" + c.val(results) : "show:" + c.val(results));
            });
        });
        api.last().resolve("R:a");
        await settle();
        expect(log).toEqual(["loading:none", "show:R:a"]);
        c.set(query, "ab");
        c.set(query, "abc");
        expect(log).toEqual(["loading:none", "show:R:a", "loading:R:a"]);
        api.calls[1].resolve("R:ab");
        await settle();
        expect(log).toEqual(["loading:none", "show:R:a", "loading:R:a"]);
        api.calls[2].resolve("R:abc");
        await settle();
        expect(log).toEqual(["loading:none", "show:R:a", "loading:R:a", "show:R:abc"]);
        expect(results.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("the stale request's rejection after a keystroke never fails the task", async () => {
        /** README Stale activation safety: "if a promise rejects after the node was invalidated, the error is also discarded." */
        const api = fakeApi();
        const query = signal("a");
        let results;
        const r = root((r) => {
            results = r.task(query, async (q, c) => await c.suspend(api(q, c.controller().signal)));
            r.effect((c) => {
                c.rejected(results);
            });
        });
        c.set(query, "ab");
        api.calls[0].reject(new Error("AbortError"));
        await settle();
        expect(results.is(ERROR)).toBe(false);
        expect(results.is(LOADING)).toBe(true);
        api.calls[1].resolve("ok");
        await settle();
        expect(results.get()).toBe("ok");
        r.dispose();
    });

    test("an abort listener that rejects the request at once does not fail the new run", async () => {
        /** README c.controller(): aborted "when the node re-runs ... before its cleanups run"; the old run's rejection is stale. */
        const query = signal("a");
        const reqs = [];
        let results;
        const r = root((r) => {
            results = r.task(query, async (q, c) => {
                const d = deferred();
                c.controller().signal.addEventListener("abort", () => d.reject(new Error("aborted " + q)));
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.effect((c) => {
                c.rejected(results);
            });
        });
        c.set(query, "b");
        await settle();
        expect(results.is(ERROR)).toBe(false);
        reqs[1].resolve("B");
        await settle();
        expect(results.get()).toBe("B");
        r.dispose();
    });

    test("a spawn that waits on the search task re-renders once per settled result, not per keystroke", async () => {
        /** README Task example: "If the task invalidates while the spawn is waiting, the spawn stays suspended until the task settles." */
        const api = fakeApi();
        const query = signal("a");
        const rendered = [];
        const r = root((r) => {
            const results = r.task(query, async (q, c) => await c.suspend(api(q)));
            r.spawn(async (c) => {
                rendered.push(await c.suspend(results));
            });
        });
        c.set(query, "ab");
        c.set(query, "abc");
        api.calls[0].resolve("R:a");
        api.calls[1].resolve("R:ab");
        await settle();
        expect(rendered).toEqual([]);
        api.calls[2].resolve("R:abc");
        await settle();
        expect(rendered).toEqual(["R:abc"]);
        c.set(query, "abcd");
        api.calls[3].resolve("R:abcd");
        await settle();
        expect(rendered).toEqual(["R:abc", "R:abcd"]);
        r.dispose();
    });

    test("the search spawn's cleanup runs once per keystroke, before the next request starts", async () => {
        /** README c.cleanup(): "Runs a cleanup method every time the node updates"; teardown order: abort, then cleanups. */
        const api = fakeApi();
        const query = signal("a");
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const q = c.val(query);
                const ctrl = c.controller();
                c.cleanup(() => log.push("cleanup " + q + " aborted=" + ctrl.signal.aborted));
                log.push("fetch " + q);
                await c.suspend(api(q, ctrl.signal));
            });
        });
        c.set(query, "ab");
        expect(log).toEqual(["fetch a", "cleanup a aborted=true", "fetch ab"]);
        r.dispose();
        expect(log).toEqual(["fetch a", "cleanup a aborted=true", "fetch ab", "cleanup ab aborted=true"]);
    });
});

describe("loading and error state in the UI", () => {
    test("c.pending() and c.rejected() follow a task through settle, reload, fail, and recover", async () => {
        /** README "Async state checks": pending true while loading; rejected gives the error or null; a failed task keeps its failure while it reloads (src doc startedLoading). */
        const id = signal(1);
        const reqs = [];
        const log = [];
        const r = root((r) => {
            const user = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.effect((c) => {
                if (c.pending(user)) {
                    log.push("loading");
                    return;
                }
                const err = c.rejected(user);
                log.push(err ? "error:" + msg(err) : "user:" + c.val(user));
            });
        });
        reqs[0].resolve("ada");
        await settle();
        c.set(id, 2);
        reqs[1].reject(new Error("404"));
        await settle();
        c.set(id, 3);
        reqs[2].resolve("bob");
        await settle();
        expect(log).toEqual(["loading", "user:ada", "loading", "error:404", "loading", "user:bob"]);
        r.dispose();
    });

    test("a reader of a failed task that reloads sees the old error and pending together, then the new value", async () => {
        /** src startedLoading: "A task that failed keeps its failure while it loads again ... c.rejected() returns it." */
        const id = signal(1);
        const reqs = [];
        const log = [];
        const r = root((r) => {
            const user = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.effect((c) => {
                log.push([c.pending(user), msg(c.rejected(user))]);
            });
        });
        reqs[0].reject(new Error("down"));
        await settle();
        c.set(id, 2);
        reqs[1].resolve("ok");
        await settle();
        expect(log).toEqual([[true, null], [false, "down"], [true, "down"], [false, null]]);
        r.dispose();
    });

    test("zero-arg c.pending() in an effect that reads two tasks is true until both have settled", async () => {
        /** README: "c.pending() with no argument asks 'am I pending?': whether anything the node has read so far in this run is loading". */
        const a = deferred();
        const b = deferred();
        const log = [];
        const r = root((r) => {
            const ta = r.task(async (c) => await c.suspend(a.promise), 0);
            const tb = r.task(async (c) => await c.suspend(b.promise), 0);
            r.effect((c) => {
                const x = c.val(ta);
                const y = c.val(tb);
                log.push(c.pending() ? "loading" : x + y);
            });
        });
        a.resolve(1);
        await settle();
        b.resolve(2);
        await settle();
        expect(log).toEqual(["loading", "loading", 3]);
        r.dispose();
    });

    test("a task that reloads and settles to an equal value still runs its c.pending() readers to end loading", async () => {
        /** README Task: "They run again when it settles, even to an equal value." */
        const id = signal(1);
        const reqs = [];
        const log = [];
        let t;
        const r = root((r) => {
            t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.effect((c) => {
                log.push(c.pending(t) + ":" + c.val(t));
            });
        });
        reqs[0].resolve("same");
        await settle();
        c.set(id, 2);
        reqs[1].resolve("same");
        await settle();
        expect(log).toEqual(["true:undefined", "false:same", "true:same", "false:same"]);
        r.dispose();
    });

    test("a refresh() retry after a failure shows loading, then the value", async () => {
        /** README c.refresh(): "A retry: runs the task again"; readers see it start loading (Task). */
        let n = 0;
        const reqs = [];
        const log = [];
        let t;
        const r = root((r) => {
            t = r.task(async (c) => {
                n++;
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.effect((c) => {
                if (c.pending(t)) {
                    log.push("loading");
                } else {
                    const e = c.rejected(t);
                    log.push(e ? "error" : "ok:" + c.val(t));
                }
            });
        });
        reqs[0].reject(new Error("x"));
        await settle();
        t.refresh();
        reqs[1].resolve(5);
        await settle();
        expect(n).toBe(2);
        expect(log).toEqual(["loading", "error", "loading", "ok:5"]);
        r.dispose();
    });

    test("c.pending() on a DEFER task starts it, and is true until it settles", async () => {
        /** README Evaluation helpers: DEFER skips a node's first run; a read runs it (Compute). c.pending subscribes to the sender. */
        const d = deferred();
        let runs = 0;
        const log = [];
        const r = root((r) => {
            const t = r.task(async (c) => {
                runs++;
                return await c.suspend(d.promise);
            }, 0, DEFER);
            r.effect((c) => {
                log.push(c.pending(t) + ":" + c.val(t));
            });
        });
        expect(runs).toBe(1);
        d.resolve(9);
        await settle();
        expect(log).toEqual(["true:0", "false:9"]);
        r.dispose();
    });

    test("a spawn's c.pending(task) after an await sees a reload that starts later, and re-runs on it", async () => {
        /** README: c.pending(sender) "subscribes to a sender". */
        const id = signal(1);
        const reqs = [];
        const log = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                log.push(c.pending(t));
            });
        });
        await settle();
        reqs[0].resolve(1);
        await settle();
        c.set(id, 2);
        await settle();
        expect(log).toEqual([true, false, true]);
        r.dispose();
    });
});

describe("a task shared by several readers", () => {
    test("two spawns awaiting one task, one disposed while it loads: the other resumes, and the task has no waiter left", async () => {
        /** README Stale activation safety: "a node that has been disposed never resumes"; the live waiter resumes with the value. */
        const d = deferred();
        const got = [];
        let t, s1;
        const r = root((r) => {
            t = r.task(async (c) => await c.suspend(d.promise));
            s1 = r.spawn(async (c) => {
                got.push("s1:" + (await c.suspend(t)));
            });
            r.spawn(async (c) => {
                got.push("s2:" + (await c.suspend(t)));
            });
        });
        s1.dispose();
        d.resolve("v");
        await settle();
        expect(got).toEqual(["s2:v"]);
        r.dispose();
    });

    test("an effect and a spawn reading one task both see each reload and each settle", async () => {
        /** README Task: readers run when the task starts loading again, and again when it settles. */
        const id = signal(1);
        const reqs = [];
        const log = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.effect((c) => {
                log.push("e:" + (c.pending(t) ? "…" : c.val(t)));
            });
            r.spawn(async (c) => {
                log.push("s:" + (await c.suspend(t)));
            });
        });
        reqs[0].resolve("A");
        await settle();
        c.set(id, 2);
        reqs[1].resolve("B");
        await settle();
        expect(log.filter((x) => x[0] === "e")).toEqual(["e:…", "e:A", "e:…", "e:B"]);
        expect(log.filter((x) => x[0] === "s")).toEqual(["s:A", "s:B"]);
        r.dispose();
    });

    test("a spawn awaiting a task that fails gets the Defect at its await, and c.recover() is not needed if it catches", async () => {
        /** README §4 Errors: a failing task hands the anod error (a Defect); README 2. Await: rejection reaches you as a Defect. */
        const d = deferred();
        let caught = null;
        let s;
        const r = root((r) => {
            const t = r.task(async (c) => await c.suspend(d.promise));
            s = r.spawn(async (c) => {
                try {
                    await c.suspend(t);
                } catch (err) {
                    caught = err;
                }
            });
        });
        d.reject(new Error("boom"));
        await settle();
        expect(msg(caught)).toBe("boom");
        expect(caught.type).toBe(PANIC);
        expect(s.is(LOADING)).toBe(false);
        expect(s.is(DISPOSED)).toBe(false);
        r.dispose();
    });

    test("a spawn awaiting a failed task without catching goes to its c.recover(), and recovers when the task succeeds", async () => {
        /** README c.recover(): a rejected promise is a panic; README Spawn: re-runs when dependencies change (the task it awaited). */
        const id = signal(1);
        const reqs = [];
        const log = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.spawn(async (c) => {
                c.recover((err) => {
                    log.push("recover:" + msg(err));
                });
                log.push("ok:" + (await c.suspend(t)));
            });
        });
        reqs[0].reject(new Error("bad"));
        await settle();
        c.set(id, 2);
        reqs[1].resolve("good");
        await settle();
        expect(log).toEqual(["recover:bad", "ok:good"]);
        r.dispose();
    });

    test("a spawn in another root awaiting a task that is disposed gets a PANIC 'Awaited task was disposed'", async () => {
        /** README Stale activation safety: "the nodes waiting on it are rejected once the disposal has finished, with a Defect of type PANIC". */
        let t;
        let caught = null;
        const owner = root((r) => {
            t = r.task(async (c) => await c.suspend(new Promise(() => { })));
        });
        const r = root((r) => {
            r.spawn(async (c) => {
                try {
                    await c.suspend(t);
                } catch (err) {
                    caught = err;
                }
            });
        });
        owner.dispose();
        await settle();
        expect(caught && caught.type).toBe(PANIC);
        expect(msg(caught)).toBe("Awaited task was disposed");
        r.dispose();
    });

    test("a spawn awaiting a task owned by the same root, both disposed together, is not told", async () => {
        /** README: "A waiter that the same disposal tore down (a spawn and the task it awaits, owned by the same root) is not told". */
        let told = false;
        const r = root((r) => {
            const t = r.task(async (c) => await c.suspend(new Promise(() => { })));
            r.spawn(async (c) => {
                c.recover(() => {
                    told = true;
                });
                try {
                    await c.suspend(t);
                } catch (err) {
                    told = true;
                }
            });
        });
        r.dispose();
        await settle();
        expect(told).toBe(false);
    });

    test("a callback waiter and an await waiter on one task both get the value in the same settle", async () => {
        /** README §4: "When the task settles, the callback runs synchronously, in the same tick". */
        const d = deferred();
        const log = [];
        let t;
        const r = root((r) => {
            t = r.task(async (c) => await c.suspend(d.promise));
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    log.push("cb:" + v);
                });
            });
            r.spawn(async (c) => {
                log.push("await:" + (await c.suspend(t)));
            });
        });
        d.resolve(1);
        await settle();
        expect(log.sort()).toEqual(["await:1", "cb:1"]);
        r.dispose();
    });
});

describe("tasks chained through awaits", () => {
    test("three tasks chained by awaits settle in order, and a spawn at the end renders once per change", async () => {
        /** README Task / 2. Await: "the spawn suspends until the task settles, then resumes with the value". */
        const id = signal(1);
        const rendered = [];
        const r = root((r) => {
            const a = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i * 10)));
            const b = r.task(async (c) => (await c.suspend(a)) + 1);
            const cc = r.task(async (c) => (await c.suspend(b)) * 2);
            r.spawn(async (c) => {
                rendered.push(await c.suspend(cc));
            });
        });
        await settle(20);
        expect(rendered).toEqual([22]);
        c.set(id, 2);
        await settle(20);
        expect(rendered).toEqual([22, 42]);
        r.dispose();
    });

    test("a change in the middle of a three-deep chain still in flight lands only the final value", async () => {
        /** README Task: "The old promise is discarded if still pending. When the new result arrives, the spawn re-runs." */
        const id = signal(1);
        const reqs = [];
        const rendered = [];
        const r = root((r) => {
            const a = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push([i, d]);
                return await c.suspend(d.promise);
            });
            const b = r.task(async (c) => "b(" + (await c.suspend(a)) + ")");
            const cc = r.task(async (c) => "c(" + (await c.suspend(b)) + ")");
            r.spawn(async (c) => {
                rendered.push(await c.suspend(cc));
            });
        });
        c.set(id, 2);
        reqs[0][1].resolve("one");
        await settle(20);
        expect(rendered).toEqual([]);
        reqs[1][1].resolve("two");
        await settle(20);
        expect(rendered).toEqual(["c(b(two))"]);
        r.dispose();
    });

    test("a chain of three tasks through callbacks over settled tasks settles without a microtask", async () => {
        /** README §4: "A step whose input has settled runs at once, in the same run, so a chain over settled tasks finishes without a microtask". */
        let cc;
        const r = root((r) => {
            const a = r.task(() => 1);
            const b = r.task((c) => c.suspend(a, (v) => v + 1));
            cc = r.task((c) => c.suspend(b, (v) => v * 10));
        });
        expect(cc.is(LOADING)).toBe(false);
        expect(cc.get()).toBe(20);
        r.dispose();
    });

    test("an error at the head of a three-deep chain reaches the end, and a fix at the head recovers it", async () => {
        /** README §4 Errors: a failing task hands on the Defect; README c.rejected(): returns the error. */
        const fail = signal(true);
        const log = [];
        const r = root((r) => {
            const a = r.task(fail, async (f, c) => {
                await c.suspend(Promise.resolve());
                if (f) {
                    throw new Error("head");
                }
                return "fine";
            });
            const b = r.task(async (c) => await c.suspend(a));
            const cc = r.task(async (c) => await c.suspend(b));
            r.effect((c) => {
                if (c.pending(cc)) {
                    return;
                }
                const e = c.rejected(cc);
                log.push(e ? "err:" + msg(e) : "val:" + c.val(cc));
            });
        });
        await settle(20);
        c.set(fail, false);
        await settle(20);
        expect(log).toEqual(["err:head", "val:fine"]);
        r.dispose();
    });

    test("a spawn awaiting the end of a chain whose middle task is disposed gets the disposal PANIC", async () => {
        /** README Stale activation safety: waiters of a disposed task are rejected with a PANIC; the chain's end hands it on. */
        let mid;
        let caught = null;
        const holder = root((r) => {
            mid = r.task(async (c) => await c.suspend(new Promise(() => { })));
        });
        const r = root((r) => {
            const end = r.task(async (c) => await c.suspend(mid));
            r.spawn(async (c) => {
                try {
                    await c.suspend(end);
                } catch (err) {
                    caught = err;
                }
            });
        });
        holder.dispose();
        await settle(20);
        expect(msg(caught)).toBe("Awaited task was disposed");
        r.dispose();
    });
});

describe("c.suspend(x) without callbacks is always a guarded promise", () => {
    test("c.suspend() of a settled task returns a promise, not the value", () => {
        /** README 2. Await: "Without callbacks, c.suspend() always returns a promise, never sometimes the value". */
        let p = null;
        const r = root((r) => {
            const t = r.task(() => 5);
            r.spawn((c) => {
                p = c.suspend(t);
            });
        });
        expect(p instanceof Promise).toBe(true);
        r.dispose();
    });

    test("a spawn re-run before its await of a settled task resumes never resumes the old run", async () => {
        /** README 2. Await: "a run that re-runs or is disposed before the await resumes never resumes". */
        const n = signal(1);
        const got = [];
        const r = root((r) => {
            const t = r.task(() => "T");
            r.spawn(async (c) => {
                const i = c.val(n);
                got.push(i + ":" + (await c.suspend(t)));
            });
        });
        c.set(n, 2);
        c.set(n, 3);
        await settle();
        expect(got).toEqual(["3:T"]);
        r.dispose();
    });

    test("a spawn disposed before its await of a plain value resumes never resumes", async () => {
        /** README 2. Await: a plain value passes through, and the await is guarded like the others. */
        let after = false;
        const r = root((r) => {
            r.spawn(async (c) => {
                await c.suspend(42);
                after = true;
            });
        });
        r.dispose();
        await settle();
        expect(after).toBe(false);
    });

    test("a spawn re-run before its await of a settled array resumes never resumes the old run", async () => {
        /** README 2. Await: the guard holds for an array of settled members too. */
        const n = signal(1);
        const got = [];
        const r = root((r) => {
            const a = r.task(() => 1);
            const b = r.task(() => 2);
            r.spawn(async (c) => {
                const i = c.val(n);
                const [x, y] = await c.suspend([a, b, 3]);
                got.push([i, x, y]);
            });
        });
        c.set(n, 2);
        await settle();
        expect(got).toEqual([[2, 1, 2]]);
        r.dispose();
    });

    test("awaiting a failed settled task rejects at the await instead of throwing at the call", async () => {
        /** README 2. Await: a failure "reaches you as a Defect" at the await; misuse alone throws at once (round 7 decision). */
        let threwSync = false;
        let caught = null;
        const r = root((r) => {
            const t = r.task(() => {
                throw new Error("bad");
            });
            r.spawn(async (c) => {
                let p;
                try {
                    p = c.suspend(t);
                } catch (e) {
                    threwSync = true;
                    return;
                }
                try {
                    await p;
                } catch (e) {
                    caught = e;
                }
            });
        });
        await settle();
        expect(threwSync).toBe(false);
        expect(msg(caught)).toBe("bad");
        r.dispose();
    });

    test("a stale run's await of a failed settled task neither resumes nor reports the error", async () => {
        /** README Stale activation safety: "You are never notified about errors from stale activations." */
        const n = signal(1);
        const log = [];
        const r = root((r) => {
            const t = r.task(() => {
                throw new Error("bad");
            });
            r.spawn(async (c) => {
                const i = c.val(n);
                c.recover((e) => {
                    log.push("recover " + i);
                });
                await c.suspend(t);
                log.push("after " + i);
            });
        });
        c.set(n, 2);
        await settle();
        expect(log).toEqual(["recover 2"]);
        r.dispose();
    });

    test("awaiting a disposed task throws at the call (misuse), not at the await", () => {
        /** Round 7 decision: "Misuse (a disposed member, the node itself, a cycle) still throws at once." */
        let threw = false;
        /** Changed 2026-11-23 (snapshot): a disposal in a root fn lands when the fn returns, so the task is disposed before the root. */
        const t = c.task(() => 1);
        t.dispose();
        const r = root((r) => {
            r.spawn((c) => {
                try {
                    c.suspend(t);
                } catch (e) {
                    threw = true;
                }
            });
        });
        expect(threw).toBe(true);
        r.dispose();
    });

    test("an array with a disposed member throws at the call too", () => {
        /** Round 7 decision: misuse in an array (a disposed member) throws at once. */
        let threw = false;
        /** Changed 2026-11-23 (snapshot): a disposal in a root fn lands when the fn returns, so the member is disposed before the root. */
        const u = c.task(() => 2);
        u.dispose();
        const r = root((r) => {
            const t = r.task(() => 1);
            r.spawn((c) => {
                try {
                    c.suspend([t, u]);
                } catch (e) {
                    threw = true;
                }
            });
        });
        expect(threw).toBe(true);
        r.dispose();
    });

    test("a task that awaits a settled task subscribes to it: a change re-runs the task", async () => {
        /** README 2. Await: "The node subscribes to the task, the same as with await" (§4); a settled await subscribes too. */
        const n = signal(1);
        let t2;
        const r = root((r) => {
            const t1 = r.task(n, (v) => v * 2);
            t2 = r.task(async (c) => (await c.suspend(t1)) + 1);
            r.effect((c) => {
                c.val(t2);
            });
        });
        await settle();
        expect(t2.get()).toBe(3);
        c.set(n, 5);
        await settle();
        expect(t2.get()).toBe(11);
        r.dispose();
    });

    test("a task returning c.suspend(settledTask) settles a microtask later, with that value", async () => {
        /** README 2. Await: "If the task has settled already, the promise has its value at once, and the await resumes a microtask later." */
        let t2;
        const r = root((r) => {
            const t1 = r.task(() => "x");
            t2 = r.task((c) => c.suspend(t1));
        });
        expect(t2.is(LOADING)).toBe(true);
        await settle();
        expect(t2.is(LOADING)).toBe(false);
        expect(t2.get()).toBe("x");
        r.dispose();
    });

    test("a spawn awaiting a settled task in a loop gets the value each time and finishes", async () => {
        /** README 2. Await: each c.suspend() of a settled task is a promise of its value. */
        const got = [];
        let s;
        const r = root((r) => {
            const t = r.task(() => 7);
            s = r.spawn(async (c) => {
                for (let i = 0; i < 3; i++) {
                    got.push(await c.suspend(t));
                }
            });
        });
        await settle();
        expect(got).toEqual([7, 7, 7]);
        expect(s.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a settled task's value changing before the await resumes: the spawn re-runs and only the new run resumes", async () => {
        /** README 2. Await: a run that re-runs before the await resumes never resumes; the spawn subscribed to the task. */
        const n = signal(1);
        const got = [];
        const r = root((r) => {
            const t = r.task(n, (v) => v);
            r.spawn(async (c) => {
                got.push(await c.suspend(t));
            });
        });
        c.set(n, 2);
        await settle();
        expect(got).toEqual([2]);
        r.dispose();
    });

    test("with callbacks, a settled task's delivery runs after the fn's code, in the same run, without a microtask", () => {
        /** README §4: "onResolve(value) is called as soon as your fn returns, so the code after c.suspend() runs first ... There is still no microtask". */
        const log = [];
        let s;
        const r = root((r) => {
            const t = r.task(() => 3);
            s = r.spawn((c) => {
                c.suspend(t, (v) => {
                    log.push("cb " + v);
                });
                log.push("after");
            });
        });
        expect(log).toEqual(["after", "cb 3"]);
        expect(s.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("with callbacks, a settled task's delivery in a task settles the task before the root returns", () => {
        /** README §4: "Tasks settle with the result: in a task, what the callback returns becomes the task's value". */
        let t;
        const r = root((r) => {
            const a = r.task(() => 3);
            t = r.task((c) => c.suspend(a, (v) => v * 2));
        });
        expect(t.is(LOADING)).toBe(false);
        expect(t.get()).toBe(6);
        r.dispose();
    });

    test("with callbacks, a settled delivery's reads are tracked: a later change re-runs the spawn", () => {
        /** README §4: "Reads inside the callback are tracked like reads after an await." */
        const s1 = signal("a");
        const log = [];
        const r = root((r) => {
            const t = r.task(() => 1);
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    log.push(c.val(s1) + v);
                });
            });
        });
        c.set(s1, "b");
        expect(log).toEqual(["a1", "b1"]);
        r.dispose();
    });

    test("with callbacks, a settled plain value is delivered after the code that follows, and a later change re-runs it", () => {
        /** README §4: a plain value is waited on like a settled task; "the code after c.suspend() runs first". */
        const s1 = signal(1);
        const log = [];
        const r = root((r) => {
            r.spawn((c) => {
                const v = c.val(s1);
                c.suspend(v * 10, (x) => {
                    log.push("cb " + x);
                });
                log.push("after " + v);
            });
        });
        c.set(s1, 2);
        expect(log).toEqual(["after 1", "cb 10", "after 2", "cb 20"]);
        r.dispose();
    });

    test("an await of a settled task in a step callback is the callback's own, and the task settles with what it gives", async () => {
        /** README §4: "A promise that a task's or spawn's callback returns is adopted". */
        let t;
        const r = root((r) => {
            const a = r.task(() => 1);
            const b = r.task(() => 2);
            t = r.task((c) => c.suspend(a, async (x) => x + (await c.suspend(b))));
        });
        await settle();
        expect(t.get()).toBe(3);
        r.dispose();
    });
});

describe("shields in ordinary use", () => {
    test("a shielded save finishes when its dep changes mid-flight, then the spawn re-runs once with the newest value", async () => {
        /** README c.shield(): "Changes wait ... the re-run waits until the activation ends, then runs with the fresh values." */
        const api = fakeApi();
        const draft = signal("v1");
        const saved = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(draft);
                c.shield();
                await c.suspend(api(v, c.controller().signal));
                saved.push(v);
            });
        });
        c.set(draft, "v2");
        c.set(draft, "v3");
        expect(api.calls.length).toBe(1);
        expect(api.calls[0].aborted).toBe(false);
        api.calls[0].resolve();
        await settle();
        expect(saved).toEqual(["v1"]);
        expect(api.calls.map((x) => x.arg)).toEqual(["v1", "v3"]);
        api.calls[1].resolve();
        await settle();
        expect(saved).toEqual(["v1", "v3"]);
        r.dispose();
    });

    test("a shielded save whose request fails releases the shield: the waiting change re-runs it", async () => {
        /** README c.shield(): it holds "until the activation ends: when the function returns or throws, when its promise settles". */
        const api = fakeApi();
        const draft = signal("v1");
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(draft);
                c.recover((e) => {
                    log.push("failed " + v);
                });
                c.shield();
                await c.suspend(api(v));
                log.push("saved " + v);
            });
        });
        c.set(draft, "v2");
        api.calls[0].reject(new Error("500"));
        await settle();
        expect(log).toEqual(["failed v1"]);
        expect(api.calls.length).toBe(2);
        api.calls[1].resolve();
        await settle();
        expect(log).toEqual(["failed v1", "saved v2"]);
        r.dispose();
    });

    test("a shielded save whose request fails with no handler releases the root's other updates", async () => {
        /** README c.shield(): the shield ends when the activation ends, failed or not; a failed spawn is disposed (unhandled panic). */
        const api = fakeApi();
        const draft = signal("v1");
        const other = signal(0);
        const seen = [];
        let errs = 0;
        const r = root((r) => {
            r.recover(() => {
                errs++;
            });
            r.spawn(async (c) => {
                const v = c.val(draft);
                c.shield();
                await c.suspend(api(v));
            });
            r.effect((c) => {
                seen.push(c.val(other));
            });
        });
        c.set(draft, "v2");
        api.calls[0].reject(new Error("500"));
        await settle();
        c.set(other, 1);
        expect(errs).toBe(1);
        expect(seen).toEqual([0, 1]);
        let disposed = false;
        r.cleanup(() => {
            disposed = true;
        });
        r.dispose();
        expect(disposed).toBe(true);
    });

    test("disposing the root during a shielded save waits for the save, then tears down, cleanups last", async () => {
        /** README c.shield(): "Disposal waits ... Then the subtree is torn down, children first, so a cleanup on the root is the 'shutdown finished' hook." */
        const api = fakeApi();
        const log = [];
        const r = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            r.spawn(async (c) => {
                c.cleanup(() => log.push("spawn cleanup"));
                c.shield();
                await c.suspend(api("x"));
                log.push("saved");
            });
        });
        r.dispose();
        expect(log).toEqual([]);
        api.calls[0].resolve();
        await settle();
        expect(log).toEqual(["saved", "spawn cleanup", "root cleanup"]);
    });

    test("a shielded save that awaits a task owned by the same root, with the root disposed, still gets the task's value", async () => {
        /** README c.shield(): "Meanwhile, the disposed subtree is frozen ... The shielded activation keeps going"; the task it awaits settles. */
        const d = deferred();
        const log = [];
        const r = root((r) => {
            const token = r.task(async (c) => await c.suspend(d.promise));
            r.spawn(async (c) => {
                c.shield();
                const tk = await c.suspend(token);
                log.push("saved with " + tk);
            });
        });
        r.dispose();
        d.resolve("tok");
        await settle();
        expect(log).toEqual(["saved with tok"]);
    });

    test("a shield in a sync spawn with a callback suspend ends when the callback delivers", () => {
        /** README c.shield(): it holds "until the activation ends ... when a callback suspend delivers". */
        const n = signal(1);
        let resolve;
        const runs = [];
        const r = root((r) => {
            r.spawn((c) => {
                runs.push(c.val(n));
                c.shield();
                c.suspend((res) => {
                    resolve = res;
                });
            });
        });
        c.set(n, 2);
        expect(runs).toEqual([1]);
        resolve();
        expect(runs).toEqual([1, 2]);
        r.dispose();
    });

    test("a shield in a spawn whose sync fn returns ends at once", () => {
        /** README c.shield(): it holds until the activation ends, "when the function returns". */
        const n = signal(1);
        const runs = [];
        const r = root((r) => {
            r.spawn((c) => {
                runs.push(c.val(n));
                c.shield();
            });
        });
        c.set(n, 2);
        expect(runs).toEqual([1, 2]);
        r.dispose();
    });

    test("a shield in an async fn with no await ends when its promise settles", async () => {
        /** README c.shield(): it holds until "its promise settles". */
        const n = signal(1);
        const runs = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                runs.push(c.val(n));
                c.shield();
            });
        });
        c.set(n, 2);
        expect(runs).toEqual([1]);
        await settle();
        expect(runs).toEqual([1, 2]);
        r.dispose();
    });

    test("a shield in a sync effect that throws ends with the throw: the effect's sibling updates are not frozen", () => {
        /** README c.shield(): "when the function returns or throws". */
        const n = signal(1);
        const m = signal(0);
        const seen = [];
        const r = root((r) => {
            r.recover(() => { });
            r.effect((c) => {
                if (c.val(n) === 2) {
                    c.shield();
                    throw new Error("x");
                }
            });
            r.effect((c) => {
                seen.push(c.val(m));
            });
        });
        c.set(n, 2);
        c.set(m, 1);
        expect(seen).toEqual([0, 1]);
        let disposed = false;
        r.cleanup(() => {
            disposed = true;
        });
        r.dispose();
        expect(disposed).toBe(true);
    });

    test("an owner effect that re-runs during a child's shielded save re-runs once, after the save", async () => {
        /** README c.shield(): "Owners wait ... re-runs once the activation ends, so the old and the new run never overlap." */
        const api = fakeApi();
        const route = signal("a");
        const log = [];
        const r = root((r) => {
            r.effect((c) => {
                const page = c.val(route);
                log.push("route " + page);
                c.spawn(async (c) => {
                    c.shield();
                    await c.suspend(api(page));
                    log.push("saved " + page);
                });
            });
        });
        c.set(route, "b");
        c.set(route, "c");
        expect(log).toEqual(["route a"]);
        api.calls[0].resolve();
        await settle();
        expect(log).toEqual(["route a", "saved a", "route c"]);
        r.dispose(true);
    });

    test("two shielded saves under one root: disposal waits for both, and tears down after the last", async () => {
        /** README c.shield(): disposal waits until the activation ends; a cleanup on the root is the "shutdown finished" hook. */
        const api = fakeApi();
        let done = false;
        const r = root((r) => {
            r.cleanup(() => {
                done = true;
            });
            r.spawn(async (c) => {
                c.shield();
                await c.suspend(api(1));
            });
            r.spawn(async (c) => {
                c.shield();
                await c.suspend(api(2));
            });
        });
        r.dispose();
        api.calls[0].resolve();
        await settle();
        expect(done).toBe(false);
        api.calls[1].resolve();
        await settle();
        expect(done).toBe(true);
    });

    test("a shielded save waiting on a task that another root disposes is told, ends, and its pending change re-runs it", async () => {
        /** README Stale activation safety: "A shielded node ... is told"; c.shield() ends when its run fails. */
        let t;
        const n = signal(1);
        const log = [];
        const holder = root((r) => {
            t = r.task(async (c) => await c.suspend(new Promise(() => { })));
        });
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(n);
                c.recover((e) => {
                    log.push("recover " + v + " " + msg(e));
                });
                if (v === 1) {
                    c.shield();
                    await c.suspend(t);
                }
                log.push("run " + v);
            });
        });
        c.set(n, 2);
        holder.dispose();
        await settle();
        expect(log).toEqual(["recover 1 Awaited task was disposed", "run 2"]);
        r.dispose();
    });

    test("dispose(true) of a root during a shielded save never resumes the save, and the root is disposed at once", async () => {
        /** README: "dispose(true) doesn't wait. It ends every shield under the node, aborts their controllers, runs the cleanups, and drops each shielded continuation at its next c.suspend()". */
        const api = fakeApi();
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                c.cleanup(() => log.push("cleanup"));
                c.shield();
                await c.suspend(api("x", c.controller().signal));
                log.push("resumed");
            });
        });
        r.dispose(true);
        expect(r.is(DISPOSED)).toBe(true);
        expect(api.calls[0].aborted).toBe(true);
        expect(log).toEqual(["cleanup"]);
        api.calls[0].resolve();
        await settle();
        expect(log).toEqual(["cleanup"]);
    });
});

describe("writes after an await", () => {
    test("a fetch-then-store spawn's c.set() after the await lands when the step ends, after the next line", async () => {
        /** README Basic: a write at idle notifies at once ("every reader sees a consistent state the moment a write returns"). */
        const user = signal(null);
        const log = [];
        const r = root((r) => {
            r.effect((c) => {
                log.push("render " + c.val(user));
            });
            r.spawn(async (c) => {
                const u = await c.suspend(Promise.resolve("ada"));
                c.set(user, u);
                log.push("after set");
            });
        });
        await settle();
        /** Changed 2026-11-23 (snapshot): a continuation step is one tick; its write lands when the step ends. */
        expect(log).toEqual(["render null", "after set", "render ada"]);
        r.dispose();
    });

    test("two writes in a batch after an await run their shared reader once", async () => {
        /** README Batching: writes in a batch are applied together, and readers run once. */
        const a = signal(0);
        const b = signal(0);
        const log = [];
        const r = root((r) => {
            r.effect((c) => {
                log.push(c.val(a) + c.val(b));
            });
            r.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                batch(() => {
                    c.set(a, 1);
                    c.set(b, 2);
                });
            });
        });
        await settle();
        expect(log).toEqual([0, 3]);
        r.dispose();
    });

    test("a spawn's write after an await to a signal it read re-runs it once, after the step, and the old run stops at its next suspend", async () => {
        /** README c.suspend(): "the continuation's own writes and disposals: they land when the step ends, and its next c.suspend() stops it." */
        const n = signal(0);
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(n);
                log.push("start " + v);
                await c.suspend(Promise.resolve());
                if (v === 0) {
                    c.set(n, 1);
                    log.push("wrote");
                }
                await c.suspend(Promise.resolve());
                log.push("end " + v);
            });
        });
        await settle();
        expect(log).toEqual(["start 0", "wrote", "start 1", "end 1"]);
        r.dispose();
    });

    test("c.set() after an await in a persistence spawn rolls back, and re-runs the spawn that read it", async () => {
        /** README Contextual writes: "c.set() writes back without re-triggering the spawn". */
        const name = signal("alice");
        const api = fakeApi();
        const rendered = [];
        let runs = 0;
        const r = root((r) => {
            r.spawn(async (c) => {
                runs++;
                const v = c.val(name);
                const res = await c.suspend(api(v));
                if (!res.ok) {
                    c.set(name, res.rollback);
                }
            });
            r.effect((c) => {
                rendered.push(c.val(name));
            });
        });
        c.set(name, "bob");
        api.calls[1].resolve({ ok: false, rollback: "alice" });
        await settle();
        expect(rendered).toEqual(["alice", "bob", "alice"]);
        /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped; the rollback re-runs the spawn that read name. */
        expect(runs).toBe(3);
        r.dispose();
    });

    test("a spawn's write after an await that disposes a sibling waiting on a promise stops the sibling", async () => {
        /** README Stale activation safety: a disposed node never resumes. */
        const show = signal(true);
        const d = deferred();
        let resumed = false;
        const r = root((r) => {
            r.effect((c) => {
                if (c.val(show)) {
                    c.spawn(async (c) => {
                        await c.suspend(d.promise);
                        resumed = true;
                    });
                }
            });
            r.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                c.set(show, false);
            });
        });
        await settle();
        d.resolve();
        await settle();
        expect(resumed).toBe(false);
        r.dispose();
    });

    test("a task's write after an await to a signal another task reads makes that task reload", async () => {
        /** README Basic: writes from anywhere notify readers; README Task: readers see the reload. */
        const page = signal(1);
        const go = deferred();
        const log = [];
        const r = root((r) => {
            const list = r.task(page, async (p, c) => await c.suspend(Promise.resolve("page" + p)));
            r.spawn(async (c) => {
                await c.suspend(go.promise);
                c.set(page, 2);
            });
            r.effect((c) => {
                if (!c.pending(list)) {
                    log.push(c.val(list));
                }
            });
        });
        await settle(20);
        go.resolve();
        await settle(20);
        expect(log).toEqual(["page1", "page2"]);
        r.dispose();
    });
});

describe("c.defer()", () => {
    test("a token read with c.defer() that changes during the fetch re-runs the task after it settles", async () => {
        /** README c.defer(): "At settle time, authToken is subscribed. If it changed during the fetch, the task re-runs." */
        const token = signal("t1");
        const api = fakeApi();
        let data;
        const r = root((r) => {
            data = r.task(async (c) => {
                const tk = c.defer(token);
                return await c.suspend(api(tk));
            });
            r.effect((c) => {
                c.val(data);
            });
        });
        c.set(token, "t2");
        expect(api.calls.length).toBe(1);
        api.calls[0].resolve("d1");
        await settle();
        expect(api.calls.map((x) => x.arg)).toEqual(["t1", "t2"]);
        api.calls[1].resolve("d2");
        await settle();
        expect(data.get()).toBe("d2");
        r.dispose();
    });

    test("a spawn awaiting a task with a changed deferred token gets the first value, then the refreshed one", async () => {
        /** README c.defer(): the task settles, then re-runs; README Task: a spawn awaiting it resumes with each value. */
        const token = signal("t1");
        const api = fakeApi();
        const got = [];
        const r = root((r) => {
            const data = r.task(async (c) => await c.suspend(api(c.defer(token))));
            r.spawn(async (c) => {
                got.push(await c.suspend(data));
            });
        });
        c.set(token, "t2");
        api.calls[0].resolve("d1");
        await settle();
        api.calls[1].resolve("d2");
        await settle();
        expect(got[got.length - 1]).toBe("d2");
        expect(got.indexOf("d2")).toBe(got.length - 1);
        r.dispose();
    });

    test("a deferred read in a spawn: a change during the await does not cancel it, and re-runs it after", async () => {
        /** README c.defer(): "you need a value for async work but don't want changes to that value to cancel your in-flight operation". */
        const token = signal("t1");
        const api = fakeApi();
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const tk = c.defer(token);
                await c.suspend(api(tk));
                log.push("done " + tk);
            });
        });
        c.set(token, "t2");
        expect(api.calls.length).toBe(1);
        api.calls[0].resolve();
        await settle();
        expect(log).toEqual(["done t1"]);
        expect(api.calls.length).toBe(2);
        api.calls[1].resolve();
        await settle();
        expect(log).toEqual(["done t1", "done t2"]);
        r.dispose();
    });

    test("a deferred dep is subscribed after the run settles: a later change re-runs the task", async () => {
        /** README c.defer(): "the dependency is registered at settle time". */
        const token = signal("t1");
        let runs = 0;
        const r = root((r) => {
            const data = r.task(async (c) => {
                runs++;
                const tk = c.defer(token);
                return await c.suspend(Promise.resolve(tk));
            });
            r.effect((c) => {
                c.val(data);
            });
        });
        await settle();
        expect(runs).toBe(1);
        c.set(token, "t2");
        await settle();
        expect(runs).toBe(2);
        r.dispose();
    });

    test("a deferred dep of a task that failed is still subscribed: a fix to it retries the task", async () => {
        /** README c.defer(): the dep "is registered at settle time"; a failed settle ends the activation too (src EffectProto._settle "failed or not"). */
        const token = signal("bad");
        const log = [];
        const r = root((r) => {
            const data = r.task(async (c) => {
                const tk = c.defer(token);
                await c.suspend(Promise.resolve());
                if (tk === "bad") {
                    throw new Error("401");
                }
                return "ok";
            });
            r.effect((c) => {
                if (c.pending(data)) {
                    return;
                }
                const e = c.rejected(data);
                log.push(e ? "err" : c.val(data));
            });
        });
        await settle();
        c.set(token, "good");
        await settle();
        expect(log).toEqual(["err", "ok"]);
        r.dispose();
    });
});

describe("cancellation through c.controller()", () => {
    test("a spawn's controller is aborted when it is disposed mid-fetch", () => {
        /** README c.controller(): "automatically aborted when the node re-runs or is disposed". */
        const api = fakeApi();
        let s;
        const r = root((r) => {
            s = r.spawn(async (c) => {
                await c.suspend(api("x", c.controller().signal));
            });
        });
        s.dispose();
        expect(api.calls[0].aborted).toBe(true);
        r.dispose();
    });

    test("a task's controller is aborted when a reader's pull re-runs it mid-fetch", async () => {
        /** README c.refresh() / Task: "A task or spawn in flight is replaced ... its controller is aborted and its result dropped." */
        const api = fakeApi();
        const id = signal(1);
        let t;
        const r = root((r) => {
            t = r.task(id, async (i, c) => await c.suspend(api(i, c.controller().signal)));
        });
        c.set(id, 2);
        t.get();
        expect(api.calls.map((x) => x.aborted)).toEqual([true, false]);
        api.calls[1].resolve("two");
        api.calls[0].resolve("one");
        await settle();
        expect(t.get()).toBe("two");
        r.dispose();
    });

    test("task.refresh() mid-fetch aborts the old request and drops its result", async () => {
        /** README c.refresh(): "A task or spawn in flight is replaced, as on any re-run: its controller is aborted and its result dropped." */
        const api = fakeApi();
        let t;
        const log = [];
        const r = root((r) => {
            t = r.task(async (c) => await c.suspend(api(0, c.controller().signal)));
            r.effect((c) => {
                if (!c.pending(t)) {
                    log.push(c.val(t));
                }
            });
        });
        t.refresh();
        expect(api.calls.map((x) => x.aborted)).toEqual([true, false]);
        api.calls[0].resolve("old");
        await settle();
        expect(log).toEqual([]);
        api.calls[1].resolve("new");
        await settle();
        expect(log).toEqual(["new"]);
        r.dispose();
    });

    test("spawn.refresh() mid-fetch aborts and re-runs it once", async () => {
        /** README c.refresh(): "Runs a compute, task, effect, spawn or action again". */
        const api = fakeApi();
        let s;
        const log = [];
        const r = root((r) => {
            s = r.spawn(async (c) => {
                const n = api.calls.length;
                log.push(await c.suspend(api(n, c.controller().signal)));
            });
        });
        s.refresh();
        expect(api.calls.length).toBe(2);
        expect(api.calls[0].aborted).toBe(true);
        api.calls[0].resolve("a");
        api.calls[1].resolve("b");
        await settle();
        expect(log).toEqual(["b"]);
        r.dispose();
    });

    test("one controller shared by two parallel requests in an array await aborts both on re-run", () => {
        /** README c.controller(): "Every call within one activation returns the same controller, so several requests can share its signal." */
        const api = fakeApi();
        const id = signal(1);
        const r = root((r) => {
            r.spawn(async (c) => {
                const i = c.val(id);
                await c.suspend([api("a" + i, c.controller().signal), api("b" + i, c.controller().signal)]);
            });
        });
        c.set(id, 2);
        expect(api.calls.map((x) => x.aborted)).toEqual([true, true, false, false]);
        r.dispose();
    });

    test("a controller aborted by the user mid-run is replaced by a fresh one on the next call", async () => {
        /** README c.controller(): "If you abort it yourself, the next call returns a fresh one." */
        let a, b;
        const r = root((r) => {
            r.spawn(async (c) => {
                a = c.controller();
                a.abort();
                await c.suspend(Promise.resolve());
                b = c.controller();
            });
        });
        await settle();
        expect(a.signal.aborted).toBe(true);
        expect(b === a).toBe(false);
        expect(b.signal.aborted).toBe(false);
        r.dispose();
    });

    test("the controller taken after an await is the run's own, aborted on the next re-run", async () => {
        /** README c.controller(): one controller per activation, aborted when the node re-runs. */
        const id = signal(1);
        const ctrls = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                c.val(id);
                await c.suspend(Promise.resolve());
                ctrls.push(c.controller());
                await c.suspend(new Promise(() => { }));
            });
        });
        await settle();
        c.set(id, 2);
        expect(ctrls[0].signal.aborted).toBe(true);
        r.dispose();
    });
});

describe("disposal while in flight", () => {
    test("a root disposed during a fetch: the continuation never runs, the cleanup runs, nothing is left loading", async () => {
        /** README Stale activation safety: "a node that has been disposed never resumes, whatever it waits on". */
        const api = fakeApi();
        const log = [];
        let s, t;
        const r = root((r) => {
            t = r.task(async (c) => await c.suspend(api("t")));
            s = r.spawn(async (c) => {
                c.cleanup(() => log.push("cleanup"));
                await c.suspend(api("s"));
                log.push("resumed");
            });
        });
        r.dispose();
        api.calls[0].resolve(1);
        api.calls[1].resolve(2);
        await settle();
        expect(log).toEqual(["cleanup"]);
        expect(s.is(LOADING)).toBe(false);
        expect(t.is(LOADING)).toBe(false);
        expect(s.is(DISPOSED)).toBe(true);
    });

    test("an in-flight spawn's finalizer runs when it is disposed, after the abort and before the cleanup", () => {
        /** README c.finalize(): "When a re-run or dispose interrupts an activation still in flight, its finalizers run right after its controller is aborted, before ... its cleanups run." */
        const log = [];
        let s;
        const r = root((r) => {
            s = r.spawn(async (c) => {
                c.controller().signal.addEventListener("abort", () => log.push("abort"));
                c.cleanup(() => log.push("cleanup"));
                c.finalize(() => log.push("finalize"));
                await c.suspend(new Promise(() => { }));
            });
        });
        s.dispose();
        expect(log).toEqual(["abort", "finalize", "cleanup"]);
        r.dispose();
    });

    test("an in-flight spawn's finalizer runs once on a re-run, and the new run's finalizer runs when it completes", async () => {
        /** README c.finalize(): runs at the end of this run; an interrupted run's finalizers run at the re-run. */
        const n = signal(1);
        const d = deferred();
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(n);
                c.finalize(() => log.push("fin " + v));
                await c.suspend(v === 1 ? new Promise(() => { }) : d.promise);
            });
        });
        c.set(n, 2);
        expect(log).toEqual(["fin 1"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["fin 1", "fin 2"]);
        r.dispose();
        expect(log).toEqual(["fin 1", "fin 2"]);
    });

    test("an owner effect re-run disposes its in-flight child spawn, whose late result is dropped", async () => {
        /** README Stale activation safety: a disposed node never resumes; owners dispose children on re-run (c.cleanup()). */
        const route = signal("a");
        const reqs = [];
        const log = [];
        const r = root((r) => {
            r.effect((c) => {
                const page = c.val(route);
                c.spawn(async (c) => {
                    const d = deferred();
                    reqs.push(d);
                    log.push(page + ":" + (await c.suspend(d.promise)));
                });
            });
        });
        c.set(route, "b");
        reqs[0].resolve("A");
        reqs[1].resolve("B");
        await settle();
        expect(log).toEqual(["b:B"]);
        r.dispose();
    });

    test("a spawn disposed while awaiting an array of loading tasks leaves no waiter on them: the tasks settle cleanly for others", async () => {
        /** README Stale activation safety; a later waiter still gets the values. */
        const a = deferred();
        const b = deferred();
        let s;
        const got = [];
        const r = root((r) => {
            const ta = r.task(async (c) => await c.suspend(a.promise));
            const tb = r.task(async (c) => await c.suspend(b.promise));
            s = r.spawn(async (c) => {
                got.push("s1", await c.suspend([ta, tb]));
            });
            r.spawn(async (c) => {
                got.push("s2", await c.suspend([ta, tb]));
            });
        });
        s.dispose();
        a.resolve(1);
        b.resolve(2);
        await settle();
        expect(got).toEqual(["s2", [1, 2]]);
        r.dispose();
    });

    test("a task disposed with its owner while awaited through callbacks by a spawn in another root: onReject gets the PANIC", async () => {
        /** README Stale activation safety: "Every waiter gets the same value, through await and onReject alike." */
        let t;
        let got = null;
        const holder = root((r) => {
            t = r.task(async (c) => await c.suspend(new Promise(() => { })));
        });
        const r = root((r) => {
            r.spawn((c) => {
                c.suspend(t, () => { }, (e) => {
                    got = e;
                });
            });
        });
        holder.dispose();
        await settle();
        expect(got && got.type).toBe(PANIC);
        expect(msg(got)).toBe("Awaited task was disposed");
        r.dispose();
    });
});

/** An async iterable fed by hand: push(v) yields v, end() finishes it, closed tells whether return() was called. */
function feed() {
    const queue = [];
    const waiting = [];
    const state = { closed: false, done: false };
    const it = {
        [Symbol.asyncIterator]() {
            return {
                next() {
                    if (queue.length) {
                        return Promise.resolve(queue.shift());
                    }
                    if (state.done) {
                        return Promise.resolve({ value: void 0, done: true });
                    }
                    return new Promise((res) => waiting.push(res));
                },
                return() {
                    state.closed = true;
                    while (waiting.length) {
                        waiting.shift()({ value: void 0, done: true });
                    }
                    return Promise.resolve({ value: void 0, done: true });
                }
            };
        }
    };
    const put = (r) => {
        if (waiting.length) {
            waiting.shift()(r);
        } else {
            queue.push(r);
        }
    };
    return {
        it,
        state,
        push: (v) => put({ value: v, done: false }),
        end: () => {
            state.done = true;
            put({ value: void 0, done: true });
        }
    };
}

describe("streams in tasks", () => {
    test("a live-feed task ends loading at its first yield, and each later yield reaches the readers", async () => {
        /** README Task / src startAsync: "Its body goes on after the first yield ends loading". */
        const f = feed();
        const log = [];
        const r = root((r) => {
            const prices = r.task(() => f.it, 0);
            r.effect((c) => {
                log.push(c.pending(prices) + ":" + c.val(prices));
            });
        });
        f.push(10);
        await settle();
        f.push(11);
        await settle();
        f.push(12);
        await settle();
        expect(log).toEqual(["true:0", "false:10", "false:11", "false:12"]);
        r.dispose();
    });

    test("a feed task re-run by its dep closes the old iterator, and the old feed's later values never land", async () => {
        /** src resolveIterator: "Once it is not [current], the iterator is closed." README Spawn: in-flight work of the old run is dropped. */
        const sym = signal("A");
        const feeds = { A: feed(), B: feed() };
        const log = [];
        const r = root((r) => {
            const prices = r.task(sym, (s) => feeds[s].it);
            r.effect((c) => {
                if (!c.pending(prices)) {
                    log.push(c.val(prices));
                }
            });
        });
        feeds.A.push("a1");
        await settle();
        c.set(sym, "B");
        feeds.A.push("a2");
        await settle();
        feeds.B.push("b1");
        await settle();
        expect(log).toEqual(["a1", "b1"]);
        expect(feeds.A.state.closed).toBe(true);
        r.dispose();
    });

    test("an async generator task's finally runs when it is disposed while waiting for its next value", async () => {
        /** src resolveIterator closes the iterator once the activation is not current; disposal ends it (README Stale activation safety). */
        let closed = false;
        const d = deferred();
        let t;
        const r = root((r) => {
            t = r.task(async function* (c) {
                try {
                    yield 1;
                    await d.promise;
                    yield 2;
                } finally {
                    closed = true;
                }
            });
            r.effect((c) => {
                c.val(t);
            });
        });
        await settle();
        expect(t.get()).toBe(1);
        r.dispose();
        d.resolve();
        await settle();
        expect(closed).toBe(true);
    });

    test("the context works inside an async generator body: a read after the first yield subscribes the task", async () => {
        /** src isActive: "the async iterable its fn returned, which goes on after the first yield. Its context may read and suspend only then." */
        const unit = signal("€");
        const d = deferred();
        let runs = 0;
        let t;
        const r = root((r) => {
            t = r.task(async function* (c) {
                runs++;
                yield "first";
                await d.promise;
                yield "price " + c.val(unit);
            });
            r.effect((c) => {
                c.val(t);
            });
        });
        await settle();
        d.resolve();
        await settle();
        expect(t.get()).toBe("price €");
        c.set(unit, "$");
        await settle();
        expect(runs).toBe(2);
        r.dispose();
    });

    test("a spawn awaiting a feed task gets the first yield, and is re-run by the next ones", async () => {
        /** README Task: a spawn awaiting a task resumes when it settles, and "When the task settles again, the node re-runs" (§4). */
        const f = feed();
        const got = [];
        const r = root((r) => {
            const t = r.task(() => f.it);
            r.spawn(async (c) => {
                got.push(await c.suspend(t));
            });
        });
        f.push("x");
        await settle();
        f.push("y");
        await settle();
        expect(got).toEqual(["x", "y"]);
        r.dispose();
    });

    test("a feed that errors after some values fails the task, and c.rejected() sees it", async () => {
        /** src resolveIterator onError: a rejected next() fails the node. */
        const log = [];
        const d = deferred();
        const r = root((r) => {
            const t = r.task(async function* () {
                yield 1;
                await d.promise;
                throw new Error("feed lost");
            });
            r.effect((c) => {
                const e = c.rejected(t);
                log.push(e ? "err:" + msg(e) : c.pending(t) ? "loading" : c.val(t));
            });
        });
        await settle();
        d.resolve();
        await settle();
        expect(log).toEqual(["loading", 1, "err:feed lost"]);
        r.dispose();
    });

    test("a feed task's equal value after loading is a change for its readers, unless c.equal() says otherwise", async () => {
        /** Decided: a stream yielding an equal value is no change for a resource; "tasks can override this with c.equal(false)". Default task semantics: === is no change (README c.equal). */
        const f = feed();
        let runs = 0;
        const r = root((r) => {
            const t = r.task(() => f.it);
            r.effect((c) => {
                c.val(t);
                runs++;
            });
        });
        f.push(1);
        await settle();
        const before = runs;
        f.push(1);
        await settle();
        expect(runs).toBe(before);
        r.dispose();
    });

    test("a spawn returning a feed is loading until the first yield, and a re-run closes the old feed", async () => {
        /** src startAsync: an effect adopts an async iterable as a task does; src resolveIterator closes a stale one. */
        const n = signal(1);
        const feeds = [feed(), feed()];
        let s;
        const r = root((r) => {
            s = r.spawn((c) => feeds[c.val(n) - 1].it);
        });
        expect(s.is(LOADING)).toBe(true);
        feeds[0].push("a");
        await settle();
        expect(s.is(LOADING)).toBe(false);
        c.set(n, 2);
        feeds[0].push("b");
        await settle();
        expect(feeds[0].state.closed).toBe(true);
        r.dispose();
    });
});

describe("awaiting a task that moves on", () => {
    test("a task that goes back to loading between its settle and the spawn's resume: the spawn waits for the new value", async () => {
        /** README 2. Await: "a run that re-runs or is disposed before the await resumes never resumes"; README Task: readers run when the task starts loading again. */
        const id = signal(1);
        const reqs = [];
        const got = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.spawn(async (c) => {
                got.push(await c.suspend(t));
            });
        });
        reqs[0].resolve("one");
        /** The task settles a few microtasks after resolve; change id right after that, before the spawn's await resumes. */
        await tick();
        await tick();
        await tick();
        c.set(id, 2);
        await settle();
        reqs[1].resolve("two");
        await settle();
        expect(got[got.length - 1]).toBe("two");
        expect(got.filter((x) => x === "two").length).toBe(1);
        r.dispose();
    });

    test("an array await over two tasks resumes with a consistent pair when the first reloads while the second loads", async () => {
        /** src waitArray: "Only a full scan that finds nothing loading resolves it, so the values are a consistent snapshot". */
        const id = signal(1);
        const reqsA = [];
        const b = deferred();
        const got = [];
        const r = root((r) => {
            const ta = r.task(id, async (i, c) => {
                const d = deferred();
                reqsA.push(d);
                return await c.suspend(d.promise);
            });
            const tb = r.task(async (c) => await c.suspend(b.promise));
            r.spawn(async (c) => {
                got.push(await c.suspend([ta, tb]));
            });
        });
        reqsA[0].resolve("a1");
        await settle();
        c.set(id, 2);
        b.resolve("b1");
        await settle();
        expect(got).toEqual([]);
        reqsA[1].resolve("a2");
        await settle();
        expect(got).toEqual([["a2", "b1"]]);
        r.dispose();
    });

    test("a cached task that answers synchronously after a load resumes the spawn waiting on it", async () => {
        /** src ComputeProto._update: "A sync result that ends loading is a change whatever the value ... and resumes the waiters". */
        const useCache = signal(false);
        const got = [];
        let t;
        const r = root((r) => {
            t = r.task((c) => (c.val(useCache) ? "cached" : c.suspend(new Promise(() => { }))));
            r.spawn(async (c) => {
                got.push(await c.suspend(t));
            });
        });
        c.set(useCache, true);
        await settle();
        expect(got).toEqual(["cached"]);
        expect(t.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a compute that labels a task's state follows it through reload and settle, and its effect sees each label", async () => {
        /** README c.pending()/Task: readers (a compute too) run when the task starts loading and when it settles. */
        const id = signal(1);
        const reqs = [];
        const log = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            const label = r.compute((c) => (c.pending(t) ? "…" : "user " + c.val(t)));
            r.effect((c) => {
                log.push(c.val(label));
            });
        });
        reqs[0].resolve("ada");
        await settle();
        c.set(id, 2);
        reqs[1].resolve("bob");
        await settle();
        expect(log).toEqual(["…", "user ada", "…", "user bob"]);
        r.dispose();
    });

    test("a spawn reading a task with c.val() re-runs once when it starts reloading, and once when it settles", async () => {
        /** README Task: "Readers of a task run when it starts loading again ... They run again when it settles ... doesn't tell them twice." */
        const id = signal(1);
        const reqs = [];
        const seen = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            }, "seed");
            r.spawn((c) => {
                seen.push(c.val(t));
            });
        });
        reqs[0].resolve("A");
        await settle();
        c.set(id, 2);
        c.set(id, 3);
        reqs[2].resolve("C");
        await settle();
        expect(seen).toEqual(["seed", "A", "A", "C"]);
        r.dispose();
    });

    test("a spawn that awaits one task then another re-runs when the first reloads while it waits on the second", async () => {
        /** README Task: the spawn subscribed to the first at its settle; its reload re-runs the spawn, and the old run is dropped. */
        const id = signal(1);
        const reqsA = [];
        const b = deferred();
        const log = [];
        const r = root((r) => {
            const ta = r.task(id, async (i, c) => {
                const d = deferred();
                reqsA.push(d);
                return await c.suspend(d.promise);
            });
            const tb = r.task(async (c) => await c.suspend(b.promise));
            r.spawn(async (c) => {
                const x = await c.suspend(ta);
                const y = await c.suspend(tb);
                log.push(x + y);
            });
        });
        reqsA[0].resolve("a1");
        await settle();
        c.set(id, 2);
        b.resolve("b");
        await settle();
        expect(log).toEqual([]);
        reqsA[1].resolve("a2");
        await settle();
        expect(log).toEqual(["a2b"]);
        r.dispose();
    });

    test("a callback waiter on a task that re-runs while loading is called once, with the newest value", async () => {
        /** README §4: "Loading task: the callbacks are stored on the task, and the node is loading until one of them runs." */
        const id = signal(1);
        const reqs = [];
        const got = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => {
                const d = deferred();
                reqs.push(d);
                return await c.suspend(d.promise);
            });
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    got.push(v);
                });
            });
        });
        c.set(id, 2);
        reqs[0].resolve("old");
        await settle();
        expect(got).toEqual([]);
        reqs[1].resolve("new");
        await settle();
        expect(got).toEqual(["new"]);
        r.dispose();
    });
});

describe("the context after an await", () => {
    test("a cleanup registered after an await runs when the spawn re-runs, and on dispose", async () => {
        /** README c.cleanup(): runs "every time the node updates, and finally when it disposes"; the context works across the await (Spawn). */
        const url = signal("a");
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const u = c.val(url);
                await c.suspend(Promise.resolve());
                log.push("open " + u);
                c.cleanup(() => log.push("close " + u));
            });
        });
        await settle();
        c.set(url, "b");
        await settle();
        r.dispose();
        expect(log).toEqual(["open a", "close a", "open b", "close b"]);
    });

    test("a child effect created after an await reacts to changes, and is disposed when the spawn re-runs", async () => {
        /** README §3: "Because anod passes context explicitly, you can freely create owned effects beyond the async boundary." */
        const url = signal("a");
        const msgIn = signal(0);
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const u = c.val(url);
                await c.suspend(Promise.resolve());
                c.effect((c) => {
                    log.push(u + ":" + c.val(msgIn));
                });
            });
        });
        await settle();
        c.set(msgIn, 1);
        c.set(url, "b");
        c.set(msgIn, 2);
        await settle();
        c.set(msgIn, 3);
        expect(log).toEqual(["a:0", "a:1", "b:2", "b:3"]);
        r.dispose();
    });

    test("a c.recover() registered after the first await catches a failure at the second", async () => {
        /** README c.recover(): handlers of the run catch its errors; "Use recover for errors in the current activation". */
        const log = [];
        let s;
        const r = root((r) => {
            s = r.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                c.recover((e) => {
                    log.push("caught " + msg(e));
                });
                await c.suspend(Promise.reject(new Error("second")));
            });
        });
        await settle();
        expect(log).toEqual(["caught second"]);
        expect(s.is(DISPOSED)).toBe(false);
        r.dispose();
    });

    test("a finalizer registered after an await runs when the run completes", async () => {
        /** README c.finalize(): "guaranteed cleanup at the end of the current activation, regardless of whether it succeeded or threw". */
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                c.finalize(() => log.push("fin"));
                await c.suspend(Promise.resolve());
                log.push("body end");
            });
        });
        await settle();
        expect(log).toEqual(["body end", "fin"]);
        r.dispose();
    });

    test("a finalizer runs when the run fails at an await, before c.recover()'s handled run ends", async () => {
        /** README c.finalize(): "regardless of whether it succeeded or threw". */
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                c.finalize(() => log.push("fin"));
                c.recover(() => {
                    log.push("recover");
                });
                await c.suspend(Promise.reject(new Error("x")));
            });
        });
        await settle();
        expect(log.sort()).toEqual(["fin", "recover"]);
        r.dispose();
    });

    test("a cleanup registered inside a step callback belongs to the run, and runs on the next re-run", async () => {
        /** README §4: "A callback continues the run"; c.cleanup() runs when the node runs again. */
        const id = signal(1);
        const log = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i)));
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    log.push("got " + v);
                    c.cleanup(() => log.push("clean " + v));
                });
            });
        });
        await settle();
        c.set(id, 2);
        await settle();
        expect(log).toEqual(["got 1", "clean 1", "got 2"]);
        r.dispose();
    });

    test("c.version() is the same before and after an await in one run, and grows on the re-run", async () => {
        /** README c.version(): "returns the current activation's sequence number. It increments every time the node re-runs." */
        const n = signal(1);
        const vs = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                c.val(n);
                const before = c.version();
                await c.suspend(Promise.resolve());
                vs.push([before, c.version()]);
            });
        });
        await settle();
        c.set(n, 2);
        await settle();
        expect(vs[0][0]).toBe(vs[0][1]);
        expect(vs[1][0]).toBe(vs[1][1]);
        expect(vs[1][0] > vs[0][0]).toBe(true);
        r.dispose();
    });

    test("a read after an await in a task subscribes it, and a change re-runs it", async () => {
        /** README Dependency tracking / Spawn: reads after an await track; the task re-runs when they change. */
        const lang = signal("en");
        let runs = 0;
        let t;
        const r = root((r) => {
            t = r.task(async (c) => {
                runs++;
                await c.suspend(Promise.resolve());
                return "hello-" + c.val(lang);
            });
            r.effect((c) => {
                c.val(t);
            });
        });
        await settle();
        c.set(lang, "sv");
        await settle();
        expect(runs).toBe(2);
        expect(t.get()).toBe("hello-sv");
        r.dispose();
    });

    test("a read that a task drops in its next run after an await no longer re-runs it", async () => {
        /** README Dependency tracking: deps are those read in the latest run. */
        const useB = signal(false);
        const a = signal(1);
        const b = signal(1);
        let runs = 0;
        const r = root((r) => {
            const t = r.task(async (c) => {
                runs++;
                const flag = c.val(useB);
                await c.suspend(Promise.resolve());
                return flag ? c.val(b) : c.val(a);
            });
            r.effect((c) => {
                c.val(t);
            });
        });
        await settle();
        c.set(useB, true);
        await settle();
        const n = runs;
        c.set(a, 2);
        await settle();
        expect(runs).toBe(n);
        c.set(b, 2);
        await settle();
        expect(runs).toBe(n + 1);
        r.dispose();
    });
});

describe("guarded steps and shields together", () => {
    /** FIXED 2026-11-22, was BUG: a spawn locked only by a lock from below (a child's held step, or a child's shield) is not held when its own guard lets a continuation through; the child's lock ends in the window, the waiting re-run lands, and the old continuation runs inside the new run. Root cause: src/internal.js:6753 holdStep() returns early for any FLAG_SHIELD node ("A node locked by a shield, its own or one below it, waits anyway"), but a lock from below can end before this node's continuation runs: countOff()/replay() of the child then re-runs it. */
    test("a parent and a child spawn whose fetches land in the same tick: a change in between waits for the parent's continuation", async () => {
        /** README c.suspend(): "Between the guard's check and the continuation, other jobs already in the microtask queue run, such as a second fetch finishing in the same tick. A re-run or disposal they cause waits until the continuation's synchronous code has run". */
        const n = signal(1);
        let resolveChild, resolveParent;
        const childFetch = new Promise((res) => {
            resolveChild = res;
        });
        const parentFetch = new Promise((res) => {
            resolveParent = res;
        });
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(n);
                log.push("start " + v);
                if (v === 1) {
                    c.spawn(async (c) => {
                        await c.suspend(childFetch);
                        log.push("child");
                    });
                    await c.suspend(parentFetch);
                    log.push("continue " + v);
                }
            });
        });
        resolveChild();
        resolveParent();
        /** A job queued after both guards, before either continuation. */
        queueMicrotask(() => c.set(n, 2));
        await settle();
        expect(log).toEqual(["start 1", "child", "continue 1", "start 2"]);
        r.dispose();
    });

    test("control: the same spawn with no child shield holds its step, and re-runs after the continuation", async () => {
        /** README c.suspend(): a re-run caused in the window waits for the continuation's synchronous code. */
        const n = signal(1);
        let release;
        const gate = new Promise((res) => {
            release = res;
        });
        const log = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const v = c.val(n);
                log.push("start " + v);
                if (v === 1) {
                    await c.suspend(gate);
                    log.push("continue " + v);
                }
            });
        });
        release();
        queueMicrotask(() => c.set(n, 2));
        await settle();
        expect(log).toEqual(["start 1", "continue 1", "start 2"]);
        r.dispose();
    });
});

/** The number of links a node has: dep links (_dep1 + _deps pairs) or sub links (_sub1 + _subs pairs). */
function depCount(node) {
    return (node._dep1 !== null ? 1 : 0) + (node._deps !== null ? node._deps.length / 2 : 0);
}
function subCount(node) {
    return (node._sub1 !== null ? 1 : 0) + (node._subs !== null ? node._subs.length / 2 : 0);
}
function waiterCount(node) {
    return node._chan === null || node._chan._waiters === null ? 0 : node._chan._waiters.length / 3;
}

describeSrc("engine state after ordinary scenarios", () => {
    test("a spawn awaiting a task through fifty reloads keeps one link each way", async () => {
        /** README Limitations: links are two-way slots; settleDeps "drops the duplicate deps that reads across awaits leave" (src). */
        const id = signal(0);
        let t, s;
        const r = root((r) => {
            t = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i)));
            s = r.spawn(async (c) => {
                await c.suspend(t);
            });
        });
        for (let i = 1; i <= 50; i++) {
            await settle();
            c.set(id, i);
        }
        await settle();
        expect(depCount(s)).toBe(1);
        expect(subCount(t)).toBe(1);
        expect(waiterCount(t)).toBe(0);
        r.dispose();
    });

    test("a search task re-run on every keystroke while a spawn waits leaves exactly one waiter, then none", async () => {
        /** src clearChannel/removeWaiter: a waiter that re-runs or settles leaves the list. */
        const api = fakeApi();
        const q = signal("");
        let t;
        const r = root((r) => {
            t = r.task(q, async (v, c) => await c.suspend(api(v)));
            r.spawn(async (c) => {
                await c.suspend(t);
            });
        });
        for (const ch of ["a", "ab", "abc", "abcd"]) {
            c.set(q, ch);
        }
        expect(waiterCount(t)).toBe(1);
        api.last().resolve("done");
        await settle();
        expect(waiterCount(t)).toBe(0);
        expect(t.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a spawn that awaits a task and also reads it with c.pending() keeps one link to it", async () => {
        /** src settleNotify pass 2: a waiter that is a sync sub already is not subscribed again. */
        const id = signal(0);
        let t, s;
        const r = root((r) => {
            t = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i)));
            s = r.spawn(async (c) => {
                if (c.pending(t)) {
                    await c.suspend(t);
                }
                await c.suspend(t);
            });
        });
        for (let i = 1; i <= 10; i++) {
            await settle();
            c.set(id, i);
        }
        await settle();
        expect(depCount(s)).toBe(1);
        expect(subCount(t)).toBe(1);
        r.dispose();
    });

    test("a disposed spawn that waited on a task in another root leaves no link or waiter on it", async () => {
        /** README Stale activation safety; src clearChannel on dispose (resetChannel). */
        let t;
        const d = deferred();
        const holder = root((r) => {
            t = r.task(async (c) => await c.suspend(d.promise));
        });
        const r = root((r) => {
            r.spawn(async (c) => {
                await c.suspend(t);
                await c.suspend(new Promise(() => { }));
            });
        });
        d.resolve(1);
        await settle();
        expect(subCount(t)).toBe(1);
        r.dispose();
        expect(subCount(t)).toBe(0);
        expect(waiterCount(t)).toBe(0);
        holder.dispose();
    });

    test("a callback spawn over a task reloading twenty times keeps one link and no waiter", async () => {
        /** README §4: "When the task settles again, the node re-runs and calls c.suspend() again." */
        const id = signal(0);
        let t, s;
        const got = [];
        const r = root((r) => {
            t = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i)));
            s = r.spawn((c) => {
                c.suspend(t, (v) => {
                    got.push(v);
                });
            });
        });
        for (let i = 1; i <= 20; i++) {
            await settle();
            c.set(id, i);
        }
        await settle();
        expect(got[got.length - 1]).toBe(20);
        expect(depCount(s)).toBe(1);
        expect(subCount(t)).toBe(1);
        expect(waiterCount(t)).toBe(0);
        r.dispose();
    });
});

describe("README examples, with the network faked", () => {
    test("the c.suspend() example: the plain await finishes the replaced run, the suspended one does not", async () => {
        /** README c.suspend(): output "await: data from /a", "await: data from /b", "suspend: data from /b". */
        const url = signal("/a");
        const loads = [];
        const load = (u) => {
            const d = deferred();
            loads.push([u, d]);
            return d.promise.then(() => "data from " + u);
        };
        const out = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const data = await load(c.val(url));
                out.push("await: " + data);
            });
            r.spawn(async (c) => {
                const data = await c.suspend(load(c.val(url)));
                out.push("suspend: " + data);
            });
        });
        c.set(url, "/b");
        for (const [, d] of loads) {
            d.resolve();
        }
        await settle();
        expect(out.filter((x) => x.startsWith("await")).sort()).toEqual(["await: data from /a", "await: data from /b"]);
        expect(out.filter((x) => x.startsWith("suspend"))).toEqual(["suspend: data from /b"]);
        r.dispose();
    });

    test("the greeting example: a task built from a failing task settles with onReject's fallback", async () => {
        /** README §4: "If onReject returns, a task settles with that value, as with .then." */
        const d = deferred();
        let greeting;
        const r = root((r) => {
            const user = r.task(async (c) => await c.suspend(d.promise));
            greeting = r.task((c) => c.suspend(user, (u) => "Hello, " + u.name, () => "Hello, guest"));
            r.effect((c) => {
                c.val(greeting);
            });
        });
        d.reject(new Error("401"));
        await settle();
        expect(greeting.get()).toBe("Hello, guest");
        expect(greeting.is(ERROR)).toBe(false);
        r.dispose();
    });

    test("the order total example: two steps over promises settle with the total, and a changed order drops the old steps", async () => {
        /** README §4: "If order changes, the task re-runs, and the steps the old run hadn't reached are dropped." */
        const order = signal({ address: "Main St 1", coupon: "SPRING" });
        const shipping = [];
        const getShipping = (address) => {
            const d = deferred();
            shipping.push([address, d]);
            return d.promise;
        };
        let taxCalls = 0;
        const getTax = () => {
            taxCalls++;
            return Promise.resolve(2);
        };
        const getDiscount = () => Promise.resolve(1);
        let total;
        const r = root((r) => {
            total = r.task((c) =>
                c.suspend(getShipping(c.val(order).address), (quotes) => {
                    const quote = quotes[0];
                    return c.suspend([getTax(quote.id), getDiscount(quote.id, c.val(order).coupon)], ([tax, discount]) => quote.price + tax - discount);
                })
            );
            r.effect((c) => {
                c.val(total);
            });
        });
        c.set(order, { address: "Elm St 2", coupon: "SPRING" });
        shipping[0][1].resolve([{ id: "q1", price: 10 }]);
        await settle();
        expect(taxCalls).toBe(0);
        shipping[1][1].resolve([{ id: "q2", price: 20 }]);
        await settle();
        expect(total.get()).toBe(21);
        expect(taxCalls).toBe(1);
        r.dispose();
    });

    test("the c.pending() delivery example: Loading..., then Ready", async () => {
        /** README §1: Prints "Loading..." then "Ready: { name: 'anod' }". */
        const d = deferred();
        const out = [];
        const r = root((r) => {
            const data = r.task(async (c) => await c.suspend(d.promise));
            r.effect((c) => {
                if (c.pending(data)) {
                    out.push("Loading...");
                    return;
                }
                out.push("Ready: " + c.val(data).name);
            });
        });
        d.resolve({ name: "anod" });
        await settle();
        expect(out).toEqual(["Loading...", "Ready: anod"]);
        r.dispose();
    });

    test("the WebSocket example: the child effect made in the open listener forwards messages until the url changes", () => {
        /** README §3: "If url changes, the spawn re-runs: the child effect is disposed, cleanup closes the old websocket, and the old resolve becomes stale". */
        const sockets = [];
        class FakeSocket {
            constructor(u) {
                this.url = u;
                this.sent = [];
                this.closed = false;
                this.listeners = {};
                sockets.push(this);
            }
            addEventListener(type, fn) {
                this.listeners[type] = fn;
            }
            send(m) {
                this.sent.push(m);
            }
            close() {
                this.closed = true;
            }
        }
        const url = signal("ws://a");
        const outgoing = signal("");
        let s;
        const r = root((r) => {
            s = r.spawn((c) => {
                const ws = new FakeSocket(c.val(url));
                c.cleanup(() => ws.close());
                c.suspend((resolve, reject) => {
                    ws.addEventListener("open", () => {
                        c.effect(outgoing, (m) => ws.send(m), DEFER);
                        resolve();
                    });
                    ws.addEventListener("error", reject);
                });
            });
        });
        expect(s.is(LOADING)).toBe(true);
        sockets[0].listeners.open();
        expect(s.is(LOADING)).toBe(false);
        c.set(outgoing, "hello");
        c.set(url, "ws://b");
        expect(sockets[0].closed).toBe(true);
        c.set(outgoing, "lost");
        sockets[1].listeners.open();
        c.set(outgoing, "again");
        expect(sockets[0].sent).toEqual(["hello"]);
        expect(sockets[1].sent).toEqual(["again"]);
        r.dispose();
    });

    test("the shield example: the batch saves every item, and the update waits for it", async () => {
        /** README c.shield(): "This update waits until the current batch finishes". */
        const saved = [];
        const pending = [];
        const saveToDb = (item) => {
            const d = deferred();
            pending.push(() => {
                saved.push(item);
                d.resolve();
            });
            return d.promise;
        };
        const todoList = signal(["buy milk", "write docs"]);
        const log = [];
        const app = root((c) => {
            c.spawn(async (c) => {
                const items = c.val(todoList);
                c.shield();
                for (const item of items) {
                    await c.suspend(saveToDb(item));
                }
                log.push("batch complete");
            });
        });
        c.set(todoList, ["deploy", "celebrate"]);
        while (pending.length) {
            pending.shift()();
            await settle();
        }
        expect(saved).toEqual(["buy milk", "write docs", "deploy", "celebrate"]);
        expect(log).toEqual(["batch complete", "batch complete"]);
        app.dispose();
    });
});

describe("keystrokes that do not change the request", () => {
    test("a keystroke that leaves the normalized query unchanged keeps the request in flight, and its result lands", async () => {
        /** README Eager creation, lazy pull / Compute: readers only run if the value changes; the task is not re-run, so its run stays current. */
        const api = fakeApi();
        const query = signal("abc");
        const shown = [];
        let t;
        const r = root((r) => {
            const normalized = r.compute((c) => c.val(query).trim().toLowerCase());
            t = r.task(async (c) => await c.suspend(api(c.val(normalized), c.controller().signal)));
            r.effect((c) => {
                if (!c.pending(t)) {
                    shown.push(c.val(t));
                }
            });
        });
        c.set(query, "abc ");
        c.set(query, "ABC");
        expect(api.calls.length).toBe(1);
        expect(api.calls[0].aborted).toBe(false);
        api.calls[0].resolve("R");
        await settle();
        expect(shown).toEqual(["R"]);
        r.dispose();
    });

    test("the same with a spawn awaiting the task: it resumes with the first request's result", async () => {
        /** As above: an unchanged compute does not re-run the task, so the spawn's wait is not disturbed. */
        const api = fakeApi();
        const query = signal("abc");
        const got = [];
        const r = root((r) => {
            const normalized = r.compute((c) => c.val(query).trim());
            const t = r.task(async (c) => await c.suspend(api(c.val(normalized))));
            r.spawn(async (c) => {
                got.push(await c.suspend(t));
            });
        });
        c.set(query, "abc  ");
        expect(api.calls.length).toBe(1);
        api.calls[0].resolve("R");
        await settle();
        expect(got).toEqual(["R"]);
        r.dispose();
    });

    test("a pending keystroke in the same tick as the response does not drop a response the query did not change", async () => {
        /** src isCurrent: a node whose pending deps turn out unchanged may still settle. */
        const api = fakeApi();
        const query = signal("abc");
        const shown = [];
        let t;
        const r = root((r) => {
            const normalized = r.compute((c) => c.val(query).trim());
            t = r.task(async (c) => await c.suspend(api(c.val(normalized))));
            r.effect((c) => {
                if (!c.pending(t)) {
                    shown.push(c.val(t));
                }
            });
        });
        api.calls[0].resolve("R");
        batch(() => {
            c.set(query, "abc ");
        });
        await settle();
        expect(api.calls.length).toBe(1);
        expect(shown).toEqual(["R"]);
        r.dispose();
    });
});

describe("open questions about the guard's window", () => {
    /** FIXED 2026-11-22, was UNSURE: a held step's continuation that throws, with a re-run that waited for it, loses its error: the re-run lands before the async fn's rejection is delivered, so c.recover() is never asked. Should a held step's failure reach the run's handlers before the waiting re-run? */
    test("a held step that throws reports its error to c.recover() before the re-run that waited", async () => {
        /** README c.suspend(): "A continuation that the guard lets through runs as current"; c.recover() catches a run's errors. */
        const n = signal(1);
        let release;
        const gate = new Promise((res) => {
            release = res;
        });
        const log = [];
        const r = root((r) => {
            r.recover((e) => {
                log.push("root " + msg(e));
            });
            r.spawn(async (c) => {
                const v = c.val(n);
                c.recover((e) => {
                    log.push("recover " + v + " " + msg(e));
                });
                if (v === 1) {
                    await c.suspend(gate);
                    throw new Error("render failed");
                }
            });
        });
        release();
        queueMicrotask(() => c.set(n, 2));
        await settle();
        expect(log).toEqual(["recover 1 render failed"]);
        r.dispose();
    });

    /** UNSURE: tasks are not held (docs/1.0-api.md "Tasks are not held ... its stale continuation's result is discarded anyway"), but a task continuation let through just before a re-run still links its reads and cleanups into the new run: a signal only the stale continuation read re-runs the task later, and its cleanup runs at the new run's teardown. The same holds for c.refresh() called from a task's own continuation at idle: it re-runs the task at once, inside the continuation (c.version() changes under it), while a spawn's waits for the step (README c.refresh(): "the node's own run included, the refresh is queued"). Should a task's guarded continuation be held too, or its reads dropped? */
    test("a task continuation let through just before its re-run does not link its reads into the new run", async () => {
        /** README c.suspend(): "A continuation that the guard lets through runs as current ... A re-run or disposal they cause waits until the continuation's synchronous code has run". */
        const id = signal(1);
        const extra = signal(0);
        let release;
        const gate = new Promise((res) => {
            release = res;
        });
        let runs = 0;
        const r = root((r) => {
            const t = r.task(async (c) => {
                runs++;
                if (c.val(id) === 1) {
                    await c.suspend(gate);
                    c.val(extra);
                    return "one";
                }
                return await c.suspend(new Promise(() => { }));
            });
            r.effect((c) => {
                c.val(t);
            });
        });
        release();
        queueMicrotask(() => c.set(id, 2));
        await settle();
        expect(runs).toBe(2);
        c.set(extra, 1);
        await settle();
        expect(runs).toBe(2);
        r.dispose();
    });
});

describe("more open questions", () => {
    test("control: c.refresh() from a spawn's own continuation waits for the step", async () => {
        /** README c.suspend(): "the continuation's own writes and disposals: they land when the step ends". */
        let runs = 0;
        let changed = null;
        const r = root((r) => {
            r.spawn(async (c) => {
                const run = ++runs;
                await c.suspend(Promise.resolve());
                if (run === 1) {
                    const before = c.version();
                    c.refresh();
                    changed = c.version() !== before;
                }
            });
        });
        await settle();
        expect(changed).toBe(false);
        expect(runs).toBe(2);
        r.dispose();
    });

    /** FIXED 2026-11-23, was UNSURE: a setup's resolve(promise) settled a task with the Promise object itself, while a promise returned by the fn or by a step callback is adopted. Decided: resolve() adopts a thenable, as a promise's resolve does. README §3 says the pair works "Like a promise", which adopts a thenable passed to resolve. Should resolve() adopt a thenable? */
    test("a setup's resolve() given a promise settles the task with the promise's value", async () => {
        /** README §3: "Like a promise, the pair settles once"; README §4: a promise a callback returns is adopted. */
        let resolve;
        let t;
        const r = root((r) => {
            t = r.task((c) => {
                c.suspend((res) => {
                    resolve = res;
                });
            });
        });
        resolve(Promise.resolve(5));
        await settle();
        expect(t.get()).toBe(5);
        r.dispose();
    });

    /** FIXED 2026-11-23, was UNSURE: a stream's iterator was closed only when it next yielded. Decided: a re-run or disposal closes it at once, as a cleanup. a feed task re-run (or disposed) while its old feed is idle leaves that feed open, e.g. events.on() keeps its listener, until another value arrives. src resolveIterator: "Once it is not [current], the iterator is closed." Should a re-run or disposal call return() at once? */
    test("a feed task re-run while its old feed is idle closes the old feed at once", async () => {
        /** src resolveIterator doc: "Once it is not [current], the iterator is closed." */
        const sym = signal("A");
        const feeds = { A: feed(), B: feed() };
        const r = root((r) => {
            const t = r.task(sym, (s) => feeds[s].it);
            r.effect((c) => {
                c.val(t);
            });
        });
        feeds.A.push(1);
        await settle();
        c.set(sym, "B");
        await settle();
        expect(feeds.A.state.closed).toBe(true);
        r.dispose();
    });
});

describe("options on async nodes", () => {
    test("an EAGER prefetch task re-runs on its dep at once, with no reader, and a spawn later gets the newest value", async () => {
        /** README EAGER: computes and tasks re-evaluate at once on a change instead of on read. */
        const api = fakeApi();
        const id = signal(1);
        let t;
        const r = root((r) => {
            t = r.task(id, async (i, c) => await c.suspend(api(i, c.controller().signal)), void 0, EAGER);
        });
        c.set(id, 2);
        expect(api.calls.map((x) => x.arg)).toEqual([1, 2]);
        expect(api.calls[0].aborted).toBe(true);
        api.calls[1].resolve("two");
        await settle();
        let got = null;
        r.spawn(async (c) => {
            got = await c.suspend(t);
        });
        await settle();
        expect(got).toBe("two");
        r.dispose();
    });

    test("an EAGER task re-run twice while loading tells its c.pending() reader once", async () => {
        /** README Task: "A task that re-runs while it is still loading doesn't tell them twice." */
        const api = fakeApi();
        const id = signal(1);
        const log = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => await c.suspend(api(i)), "seed", EAGER);
            r.effect((c) => {
                log.push(c.pending(t));
            });
        });
        c.set(id, 2);
        c.set(id, 3);
        api.calls[2].resolve("x");
        await settle();
        expect(log).toEqual([true, false]);
        r.dispose();
    });

    test("a STABLE spawn tracks a read made after its first await, and re-runs on it", async () => {
        /** README STABLE / src EffectProto._update: "A stable spawn tracks the reads of its whole first activation, after an await too". */
        const lang = signal("en");
        let runs = 0;
        const r = root((r) => {
            r.spawn(async (c) => {
                runs++;
                await c.suspend(Promise.resolve());
                c.val(lang);
            }, STABLE);
        });
        await settle();
        c.set(lang, "sv");
        await settle();
        expect(runs).toBe(2);
        r.dispose();
    });

    test("a STABLE task that awaits a loading task links it, and re-runs when it reloads", async () => {
        /** README STABLE: the deps of the first activation are kept; README Task: readers re-run on a settle. */
        const id = signal(1);
        let outer;
        let runs = 0;
        const r = root((r) => {
            const inner = r.task(id, async (i, c) => await c.suspend(Promise.resolve(i * 10)));
            outer = r.task(async (c) => {
                runs++;
                return (await c.suspend(inner)) + 1;
            }, void 0, STABLE);
            r.effect((c) => {
                c.val(outer);
            });
        });
        await settle();
        expect(outer.get()).toBe(11);
        c.set(id, 2);
        await settle();
        expect(outer.get()).toBe(21);
        r.dispose();
    });

    test("a DEFER spawn bound to a loading task skips its first run, then runs on each settle and reload start", async () => {
        /** README Evaluation helpers: DEFER skips a node's first run; README Task: "Readers of a task run when it starts loading again, while it keeps its old value". */
        const id = signal(1);
        const got = [];
        const r = root((r) => {
            const t = r.task(id, async (i, c) => await c.suspend(Promise.resolve("v" + i)));
            r.spawn(t, (v) => {
                got.push(v);
            }, DEFER);
        });
        await settle();
        c.set(id, 2);
        await settle();
        expect(got).toEqual(["v1", "v1", "v2"]);
        r.dispose();
    });
});

describe("arrays and members that end", () => {
    test("an array await whose loading member is disposed rejects with the disposal PANIC", async () => {
        /** src waitArray: "the disposal of any one rejects it with the disposal's PANIC, as it rejects every waiter". */
        let t;
        let caught = null;
        const holder = root((r) => {
            t = r.task(async (c) => await c.suspend(new Promise(() => { })));
        });
        const r = root((r) => {
            const ok = r.task(() => 1);
            r.spawn(async (c) => {
                try {
                    await c.suspend([ok, t]);
                } catch (e) {
                    caught = e;
                }
            });
        });
        holder.dispose();
        await settle();
        expect(msg(caught)).toBe("Awaited task was disposed");
        r.dispose();
    });

    test("an array await over a signal resumes with the signal's value at the time the last member settles", async () => {
        /** README Stale activation safety: "an async run always sees a snapshot that was consistent at some point in time". */
        const n = signal(1);
        const d = deferred();
        const got = [];
        const r = root((r) => {
            const t = r.task(async (c) => await c.suspend(d.promise));
            r.spawn(async (c) => {
                got.push(await c.suspend([n, t]));
            });
        });
        c.set(n, 2);
        d.resolve("t");
        await settle();
        expect(got[got.length - 1]).toEqual([2, "t"]);
        r.dispose();
    });

    test("an array await with a rejecting promise member fails with a Defect holding that error", async () => {
        /** README 2. Await Array: "A promise is waited on like a task, so a rejection reaches you as a Defect." */
        let caught = null;
        const r = root((r) => {
            const t = r.task(() => 1);
            r.spawn(async (c) => {
                try {
                    await c.suspend([t, Promise.reject(new Error("net"))]);
                } catch (e) {
                    caught = e;
                }
            });
        });
        await settle();
        expect(caught && caught.type).toBe(PANIC);
        expect(msg(caught)).toBe("net");
        r.dispose();
    });

    test("an array await of the same loading task twice resumes once with the value twice", async () => {
        /** README 2. Await Array: "Returns when all of them have settled, with the values in the same order." */
        const d = deferred();
        const got = [];
        const r = root((r) => {
            const t = r.task(async (c) => await c.suspend(d.promise));
            r.spawn(async (c) => {
                got.push(await c.suspend([t, t]));
            });
        });
        d.resolve(4);
        await settle();
        expect(got).toEqual([[4, 4]]);
        r.dispose();
    });

    test("a callback array await over two loading tasks in a task settles with the callback's result once both settle", async () => {
        /** README §4: "c.suspend(task, onResolve, onReject) reads a task, a resource, a promise, or an array of them". */
        const a = deferred();
        const b = deferred();
        let sum;
        const r = root((r) => {
            const ta = r.task(async (c) => await c.suspend(a.promise));
            const tb = r.task(async (c) => await c.suspend(b.promise));
            sum = r.task((c) => c.suspend([ta, tb], ([x, y]) => x + y));
            r.effect((c) => {
                c.val(sum);
            });
        });
        b.resolve(2);
        await settle();
        expect(sum.is(LOADING)).toBe(true);
        a.resolve(1);
        await settle();
        expect(sum.get()).toBe(3);
        r.dispose();
    });
});

describe("refresh and shields", () => {
    test("refresh() of a shielded spawn mid-save runs it again once the save ends", async () => {
        /** README c.refresh(): "A shielded one runs again once its run ends." */
        const api = fakeApi();
        let s;
        const r = root((r) => {
            s = r.spawn(async (c) => {
                c.shield();
                await c.suspend(api(api.calls.length));
            });
        });
        s.refresh();
        expect(api.calls.length).toBe(1);
        api.calls[0].resolve();
        await settle();
        expect(api.calls.length).toBe(2);
        r.dispose(true);
    });

    test("a spawn polling with c.refresh() from its continuation runs again after the step, once per poll", async () => {
        /** README c.refresh(): "as c.refresh() from inside its run"; "While the engine is busy, the node's own run included, the refresh is queued". */
        const api = fakeApi();
        const seen = [];
        const r = root((r) => {
            r.spawn(async (c) => {
                const res = await c.suspend(api(api.calls.length));
                seen.push(res);
                if (res !== "done") {
                    c.refresh();
                }
            });
        });
        api.calls[0].resolve("wait");
        await settle();
        api.calls[1].resolve("wait");
        await settle();
        api.calls[2].resolve("done");
        await settle();
        expect(seen).toEqual(["wait", "wait", "done"]);
        expect(api.calls.length).toBe(3);
        r.dispose();
    });

    test("a nested batch in a continuation commits once, at the outer batch's end", async () => {
        /** README Batching: nested batches commit with the outermost. */
        const a = signal(0);
        const b = signal(0);
        const log = [];
        const r = root((r) => {
            r.effect((c) => {
                log.push(c.val(a) + "," + c.val(b));
            });
            r.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                batch(() => {
                    c.set(a, 1);
                    batch(() => {
                        c.set(b, 1);
                    });
                    log.push("inner done");
                });
            });
        });
        await settle();
        expect(log).toEqual(["0,0", "inner done", "1,1"]);
        r.dispose();
    });
});

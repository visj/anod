import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, root, batch, c, REFUSE, PANIC, DEFER, STABLE, EAGER, DISPOSED, LOADING, ERROR } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * Round 6 break-it suite: async nodes (tasks and spawns), every form of
 * c.suspend(), thenables and async iterables, staleness guards,
 * c.shield(), c.controller(), c.pending(), c.defer(), c.rejected() after
 * awaits, re-runs and disposal while in flight.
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

/** A task that loads until the returned resolve/reject is called. */
function gate(r, opts) {
    const d = deferred();
    const task = r.task((cx) => cx.suspend(d.promise), void 0, opts);
    return { task, resolve: d.resolve, reject: d.reject };
}

/** The message of a Defect's error, or of an Error. */
function msg(err) {
    if (err === null || err === void 0) {
        return err;
    }
    const e = err.error !== void 0 ? err.error : err;
    return e instanceof Error ? e.message : e;
}

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script =
        `import { root, signal, c, batch, ERROR, LOADING, DISPOSED } from ${JSON.stringify(src)};\n` +
        `const unhandled = []; process.on("unhandledRejection", (r) => { unhandled.push(String(r && (r.message || (r.error && r.error.message)) || r)); });\n` +
        `const tick = () => Promise.resolve(); const settle = async () => { for (let i = 0; i < 20; i++) await tick(); await new Promise((res) => setTimeout(res, 10)); };\n` +
        body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

describe("one suspend per step", () => {
    /** FIXED 2026-11-22, was BUG: a callback suspend followed by a task await in the same sync fn does not throw; the run goes on and settles with the callback. Root cause: src/internal.js:2008-2011 suspend() checks FLAG_SUSPEND only on the callback paths (suspendTo/suspendWith); the promise, task and array paths below just set FLAG_SUSPEND without checking it, so a non-callback suspend after a callback one passes. */
    test("a callback suspend followed by a task await in the same sync task fn fails the run", async () => {
        /** README "Use one suspend per step ... A second suspend in the same fn or callback throws." */
        let t;
        let threw = false;
        const r = root((r) => {
            const a = r.task(() => 1);
            const b = r.task(() => 2);
            t = r.task((cx) => {
                cx.suspend(a, (v) => v + 10);
                try {
                    cx.suspend(b);
                } catch (err) {
                    threw = true;
                    throw err;
                }
                return 0;
            });
        });
        await settle();
        expect(threw).toBe(true);
        expect(t.is(ERROR)).toBe(true);
        r.dispose();
    });

    test("a callback suspend made after an await inside an async step callback fails the run", async () => {
        /** README: "in each of them a callback suspend after an await throws ... The rule holds inside a callback too." */
        let t;
        const r = root((r) => {
            const a = r.task(() => 1);
            t = r.task((cx) =>
                cx.suspend(a, async (v) => {
                    await tick();
                    return cx.suspend(a, (w) => w + v);
                })
            );
        });
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(t.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a setup suspend made inside another setup's function throws, and fails the run", async () => {
        /** README: "Calling it twice in the same place throws an error." */
        let t;
        const r = root((r) => {
            t = r.task((cx) => {
                cx.suspend((res) => {
                    cx.suspend((res2) => res2(1));
                    res(2);
                });
            });
        });
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(t.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a setup function that throws fails the task with its error instead of leaving it loading", async () => {
        /** README: a throw in the body fails the run; the setup function runs right away, in the body. */
        let t;
        const r = root((r) => {
            t = r.task((cx) => {
                cx.suspend(() => {
                    throw new Error("setup");
                });
                return 1;
            });
        });
        await settle();
        expect(t.is(LOADING)).toBe(false);
        expect(t.is(ERROR)).toBe(true);
        let err = null;
        r.spawn((cx) => {
            err = cx.rejected(t);
        });
        expect(msg(err)).toBe("setup");
        r.dispose();
    });

    test("a callback suspend in a sync spawn whose setup resolves later settles the spawn once, after the code that follows", async () => {
        /** README §3: "the code after c.suspend() always runs first, whether the result comes at once or later". */
        const log = [];
        let resolve;
        const r = root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => log.push("end"));
                cx.suspend((res) => {
                    resolve = res;
                });
                log.push("after");
            });
        });
        expect(log).toEqual(["after"]);
        resolve();
        resolve();
        expect(log).toEqual(["after", "end"]);
        r.dispose();
    });

    test("two awaits in a row in one async fn are allowed: only callback suspends count once per step", async () => {
        /** README: an async fn with several `await c.suspend(...)` is the common form (Spawn example). */
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                const a = await cx.suspend(Promise.resolve(1));
                const b = await cx.suspend(Promise.resolve(2));
                return a + b;
            });
        });
        await settle();
        expect(t.get()).toBe(3);
        r.dispose();
    });

    test("a step callback's await is its own: an async step with two awaits settles the task with its return", async () => {
        /** README: "A promise that a task's or spawn's callback returns is adopted". */
        let t;
        const r = root((r) => {
            const a = r.task(() => 1);
            t = r.task((cx) =>
                cx.suspend(a, async (v) => {
                    const x = await cx.suspend(Promise.resolve(10));
                    const y = await cx.suspend(Promise.resolve(100));
                    return v + x + y;
                })
            );
        });
        await settle();
        expect(t.get()).toBe(111);
        r.dispose();
    });
});

describe("thenables and async iterables", () => {
    test("control: c.suspend() of the same thenable resolving with a promise resumes with the promise's value", async () => {
        let got;
        const r = root((r) => {
            r.spawn(async (cx) => {
                got = await cx.suspend({
                    then(res) {
                        res(Promise.resolve(5));
                    }
                });
            });
        });
        await settle();
        expect(got).toBe(5);
        r.dispose();
    });

    test("a thenable that calls resolve then reject settles with the value", async () => {
        /** README §3: "the first call to resolve or reject wins". */
        let t;
        const r = root((r) => {
            t = r.task(() => ({
                then(res, rej) {
                    res(4);
                    rej(new Error("late"));
                }
            }));
        });
        await settle();
        expect(t.is(ERROR)).toBe(false);
        expect(t.get()).toBe(4);
        r.dispose();
    });

    test("a thenable that rejects synchronously inside then() fails the task with that error", async () => {
        let t;
        let err = null;
        const r = root((r) => {
            t = r.task(() => ({
                then(res, rej) {
                    rej(new Error("sync-reject"));
                }
            }));
        });
        await settle();
        r.spawn((cx) => {
            err = cx.rejected(t);
        });
        expect(msg(err)).toBe("sync-reject");
        r.dispose();
    });

    test("a thenable member of an array await is waited on, and the values come back in order", async () => {
        /** README Array: "A promise is waited on like a task". */
        let got;
        const r = root((r) => {
            const a = r.task(() => "a");
            r.spawn(async (cx) => {
                got = await cx.suspend([
                    a,
                    {
                        then(res) {
                            setTimeout(() => res("b"), 0);
                        }
                    },
                    "c"
                ]);
            });
        });
        await new Promise((res) => setTimeout(res, 5));
        expect(got).toEqual(["a", "b", "c"]);
        r.dispose();
    });

    test("a callback suspend on a thenable whose then() throws hands onReject a Defect with that error", async () => {
        /** README §4: "a failing task calls onReject(error) with the anod error (a Defect)"; a promise is waited on like a task. */
        let got = null;
        let t;
        const r = root((r) => {
            t = r.task((cx) =>
                cx.suspend(
                    {
                        then() {
                            throw new Error("bad-then");
                        }
                    },
                    () => "ok",
                    (e) => {
                        got = e;
                        return "recovered";
                    }
                )
            );
        });
        await settle();
        expect(msg(got)).toBe("bad-then");
        expect(typeof got.type).toBe("number");
        expect(t.get()).toBe("recovered");
        r.dispose();
    });

    test("an async iterable that finishes without yielding settles to the task's seed", async () => {
        /** internal.js resolveIterator: "if it never yielded, it settles to its current value (the seed or previous)". */
        let t;
        const r = root((r) => {
            t = r.task(
                () => ({
                    [Symbol.asyncIterator]() {
                        return {
                            next() {
                                return Promise.resolve({ value: void 0, done: true });
                            }
                        };
                    }
                }),
                7
            );
        });
        await settle();
        expect(t.is(LOADING)).toBe(false);
        expect(t.get()).toBe(7);
        r.dispose();
    });

    test("a step callback returning a thenable is adopted", async () => {
        /** README §4: "A promise that a task's or spawn's callback returns is adopted". */
        let t;
        const r = root((r) => {
            const a = r.task(() => 2);
            t = r.task((cx) =>
                cx.suspend(a, (v) => ({
                    then(res) {
                        res(v * 21);
                    }
                }))
            );
        });
        await settle();
        expect(t.get()).toBe(42);
        r.dispose();
    });
});

describe("awaiting tasks", () => {
    test("c.suspend() of a settled task returns a promise of its value, as for a loading one", async () => {
        /** Decided 2026-11-22: without callbacks, c.suspend() always returns a guarded promise. */
        let got;
        const r = root((r) => {
            const t = r.task(() => 3);
            r.spawn((cx) => {
                got = cx.suspend(t);
            });
        });
        expect(got instanceof Promise).toBe(true);
        expect(await got).toBe(3);
        r.dispose();
    });

    test("c.suspend() of a settled task after an await resumes with its value", async () => {
        let got;
        const r = root((r) => {
            const t = r.task(() => 3);
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                got = await cx.suspend(t);
            });
        });
        await settle();
        expect(got).toBe(3);
        r.dispose();
    });

    test("c.suspend() of a signal resumes with its value, and the spawn re-runs when it changes", async () => {
        /** README §2: c.suspend() accepts any sender; a settled one is read like c.val(). */
        const s = signal(1);
        const seen = [];
        const r = root((r) => {
            r.spawn(async (cx) => {
                seen.push(await cx.suspend(s));
            });
        });
        await settle();
        c.set(s, 2);
        await settle();
        expect(seen).toEqual([1, 2]);
        r.dispose();
    });

    test("awaiting the same task twice in a row gives the second await the same value", async () => {
        const log = [];
        let g;
        const r = root((r) => {
            g = gate(r);
            r.spawn(async (cx) => {
                const a = await cx.suspend(g.task);
                const b = await cx.suspend(g.task);
                log.push(a, b);
            });
        });
        g.resolve("v");
        await settle();
        expect(log).toEqual(["v", "v"]);
        r.dispose();
    });

    test("a caught failed await and c.rejected() after it give the same Defect", async () => {
        /** docs/1.0-api.md §4: "A node's value is one Defect ... So is what c.val() throws, what c.rejected() returns". */
        let caught = null;
        let seen = null;
        let g;
        const r = root((r) => {
            g = gate(r);
            r.spawn(async (cx) => {
                try {
                    await cx.suspend(g.task);
                } catch (err) {
                    caught = err;
                    seen = cx.rejected(g.task);
                }
            });
        });
        g.reject(new Error("boom"));
        await settle();
        expect(msg(caught)).toBe("boom");
        expect(seen).toBe(caught);
        r.dispose();
    });

    test("a task that awaits a task disposed before the await fails instead of loading", async () => {
        let t;
        const r = root((r) => {
            const other = r.task(() => 1);
            other.dispose();
            t = r.task(async (cx) => {
                await tick();
                return cx.suspend(other);
            });
        });
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(t.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a task that awaits itself after an await fails instead of loading forever", async () => {
        /** README §2: an await that would never settle throws rather than stays loading; reading yourself is ILLEGAL_READ. */
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                await tick();
                return cx.suspend(t);
            });
        });
        await settle();
        expect(t.is(LOADING)).toBe(false);
        expect(t.is(ERROR)).toBe(true);
        r.dispose();
    });

    test("a task awaited by three spawns, one disposed before it settles, resumes only the two live ones", async () => {
        /** README "Stale activation safety": "a node that has been disposed never resumes, whatever it waits on". */
        const log = [];
        let g;
        const r0 = root((r) => {
            g = gate(r);
        });
        const roots = ["a", "b", "c"].map((name) =>
            root((r) => {
                r.spawn(async (cx) => {
                    log.push(name + ":" + (await cx.suspend(g.task)));
                });
            })
        );
        roots[1].dispose();
        g.resolve(1);
        await settle();
        expect(log.sort()).toEqual(["a:1", "c:1"]);
        roots[0].dispose();
        roots[2].dispose();
        r0.dispose();
    });

    test("a waiting spawn replaced by its owner's re-run never resumes; the new one resumes once", async () => {
        const k = signal(0);
        const log = [];
        let g;
        const r = root((r) => {
            g = gate(r);
            r.effect((cx) => {
                const n = cx.val(k);
                cx.spawn(async (cx) => {
                    log.push(n + ":" + (await cx.suspend(g.task)));
                });
            });
        });
        c.set(k, 1);
        g.resolve("v");
        await settle();
        expect(log).toEqual(["1:v"]);
        r.dispose();
    });

    test("a spawn that awaited a task runs again when the task reloads, waits, and resumes with the new value", async () => {
        /** README Task: "Readers of a task run when it starts loading again ... They run again when it settles". */
        const s = signal(0);
        const ds = [deferred(), deferred()];
        const log = [];
        let runs = 0;
        const r = root((r) => {
            const t = r.task(async (cx) => cx.suspend(ds[cx.val(s)].promise));
            r.spawn(async (cx) => {
                runs++;
                log.push(await cx.suspend(t));
            });
        });
        ds[0].resolve("a");
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["a"]);
        ds[1].resolve("b");
        await settle();
        expect(log).toEqual(["a", "b"]);
        expect(runs).toBe(2);
        r.dispose();
    });

    test("a spawn awaiting a reloaded task is resumed even when the task settles to an equal value", async () => {
        /** README Task: "They run again when it settles, even to an equal value." */
        const s = signal(0);
        const ds = [deferred(), deferred()];
        const log = [];
        const r = root((r) => {
            const t = r.task(async (cx) => cx.suspend(ds[cx.val(s)].promise));
            r.spawn(async (cx) => {
                log.push(await cx.suspend(t));
            });
        });
        ds[0].resolve("same");
        await settle();
        c.set(s, 1);
        ds[1].resolve("same");
        await settle();
        expect(log).toEqual(["same", "same"]);
        r.dispose();
    });

    test("a task awaiting a loading task through callbacks is not loading anymore once both settle", async () => {
        /** Engine state: no stuck LOADING. */
        let g;
        let t;
        const r = root((r) => {
            g = gate(r);
            t = r.task((cx) => cx.suspend(g.task, (v) => v + 1));
        });
        expect(t.is(LOADING)).toBe(true);
        g.resolve(1);
        await settle();
        expect(t.is(LOADING)).toBe(false);
        expect(g.task.is(LOADING)).toBe(false);
        expect(t.get()).toBe(2);
        r.dispose();
    });

    test("onReject that throws fails the task with what it threw", async () => {
        /** README §4: "what it throws becomes its error". */
        let t;
        let err = null;
        const r = root((r) => {
            const bad = r.task(() => {
                throw new Error("first");
            });
            t = r.task((cx) =>
                cx.suspend(
                    bad,
                    () => 1,
                    () => {
                        throw new Error("second");
                    }
                )
            );
        });
        r.spawn((cx) => {
            err = cx.rejected(t);
        });
        expect(msg(err)).toBe("second");
        r.dispose();
    });

    test("a refused task awaited by a task hands on its REFUSE Defect", async () => {
        /** README §4: "onReject(error) with the anod error"; a task that awaits a failed task fails with the same Defect (temp3). */
        let type = 0;
        const r = root((r) => {
            const t = r.task((cx) => cx.refuse("no"));
            r.task((cx) =>
                cx.suspend(
                    t,
                    () => 0,
                    (e) => {
                        type = e.type;
                        return 1;
                    }
                )
            );
        });
        expect(type).toBe(REFUSE);
        r.dispose();
    });

    test("an array await over a task and a signal subscribes to both: a write to the signal re-runs the spawn", async () => {
        /** internal.js subscribeArray: "the awaiter subscribes to every member". */
        const s = signal(1);
        const log = [];
        let g;
        const r = root((r) => {
            g = gate(r);
            r.spawn(async (cx) => {
                const [a, b] = await cx.suspend([g.task, s]);
                log.push(a + b);
            });
        });
        g.resolve(10);
        await settle();
        c.set(s, 2);
        await settle();
        expect(log).toEqual([11, 12]);
        r.dispose();
    });

    test("c.suspend([]) without callbacks gives a promise of []", async () => {
        let got;
        const r = root((r) => {
            r.spawn((cx) => {
                got = cx.suspend([]);
            });
        });
        expect(await got).toEqual([]);
        r.dispose();
    });

    test("an array with an already-resolved promise and callbacks still waits a microtask", async () => {
        /** README §4: "a promise, alone or in an array ... always takes at least a microtask." */
        const log = [];
        const r = root((r) => {
            r.spawn((cx) => {
                cx.suspend([Promise.resolve(1)], ([v]) => {
                    log.push("cb " + v);
                });
                log.push("fn");
            });
        });
        log.push("sync end");
        await settle();
        expect(log).toEqual(["fn", "sync end", "cb 1"]);
        r.dispose();
    });

    test("a task settled with a plain value inside an array is passed through unchanged, objects included", async () => {
        /** README Array: "A plain value in the array is returned as it is." */
        const obj = { x: 1 };
        const fn = () => 0;
        let got;
        const r = root((r) => {
            r.spawn(async (cx) => {
                got = await cx.suspend([obj, fn, null, 5]);
            });
        });
        await settle();
        expect(got[0]).toBe(obj);
        expect(got[1]).toBe(fn);
        expect(got[2]).toBe(null);
        expect(got[3]).toBe(5);
        r.dispose();
    });
});

describe("flags across runs and arrays that fail", () => {
    /** Decided 2026-11-21: an array await reads its members in order, as
     *  val() calls are, and a failing member ends the reads. The members
     *  up to it are dependencies; the ones after it were never read. */
    test("a failed array await depends on the members up to the failing one, not the ones after", async () => {
        const deferred = () => {
            let resolve, reject;
            const promise = new Promise((res, rej) => {
                resolve = res;
                reject = rej;
            });
            return { promise, resolve, reject };
        };
        const a = signal(0);
        const b = signal(0);
        const c3 = signal(0);
        const c4 = signal(0);
        let d1, d2;
        const log = [];
        root((r) => {
            const t1 = r.task(async (cx) => {
                cx.val(a);
                d1 = deferred();
                return cx.suspend(d1.promise);
            });
            const t2 = r.task(async (cx) => {
                cx.val(b);
                d2 = deferred();
                return cx.suspend(d2.promise);
            });
            const t3 = r.task((cx) => cx.val(c3));
            const t4 = r.task((cx) => cx.val(c4));
            r.spawn(async (cx) => {
                log.push("run");
                cx.recover((e) => {
                    log.push("rec:" + e.error);
                });
                await cx.suspend([t1, t2, t3, t4]);
                log.push("resumed");
            });
        });
        d1.resolve(1);
        await settle();
        d2.reject("t2 failed");
        await settle();
        expect(log).toEqual(["run", "rec:t2 failed"]);
        /** t3 and t4 were never read. */
        c.set(c3, 1);
        c.set(c4, 1);
        await settle();
        expect(log).toEqual(["run", "rec:t2 failed"]);
        /** t1 was read: it reloads, and the spawn runs again. */
        c.set(a, 1);
        await settle();
        expect(log).toEqual(["run", "rec:t2 failed", "run"]);
    });

    /** FIXED 2026-11-22, was BUG: a sync spawn that read a settled task through c.suspend(task) in one run cannot make a callback suspend in its next run: it throws SUSPEND_TWICE ("after a previous suspend()"), though the previous suspend belonged to the finished run. Same after an un-awaited promise suspend. Root cause: src/internal.js:3397-3398 EffectProto._update clears FLAG_SUSPEND only when the previous run was still loading; a run that settled synchronously (the sync-result tail, src/internal.js:3539-3555) leaves FLAG_SUSPEND set, and ComputeProto._update's start mask clears it for tasks but nothing does for effects. */
    test("a spawn that read a settled task through c.suspend() can suspend with callbacks in its next run", async () => {
        /** README §3: "You can only call c.suspend() with a setup function or with callbacks once per step"; a re-run is a new run. */
        const s = signal(0);
        const log = [];
        const errs = [];
        const r = root((r) => {
            const t = r.task(() => 7);
            r.spawn((cx) => {
                cx.recover((e) => {
                    errs.push(msg(e));
                });
                if (cx.val(s) === 0) {
                    cx.suspend(t);
                    log.push("sync");
                } else {
                    cx.suspend(t, (v) => {
                        log.push("cb " + v);
                    });
                }
            });
        });
        c.set(s, 1);
        await settle();
        expect(errs).toEqual([]);
        expect(log).toEqual(["sync", "cb 7"]);
        r.dispose();
    });

    test("control: a task that read a settled task through c.suspend() can suspend with callbacks in its next run", async () => {
        const s = signal(0);
        let t2;
        const r = root((r) => {
            const t = r.task(() => 7);
            t2 = r.task((cx) => {
                if (cx.val(s) === 0) {
                    return cx.suspend(t);
                }
                return cx.suspend(t, (v) => v + 1);
            });
            r.effect((cx) => cx.val(t2));
        });
        c.set(s, 1);
        await settle();
        expect(t2.is(ERROR)).toBe(false);
        expect(t2.get()).toBe(8);
        r.dispose();
    });

    /** FIXED 2026-11-21, was BUG: a spawn whose array await fails on a member while a promise member is still loading re-runs for ever: each run's promise member becomes a fresh loading sender that the failing await subscribes the spawn to, and its settle re-runs the spawn, which fails the same way. Root cause: src/internal.js:2193 _suspendArray's catch calls subscribeArray(), which (src/internal.js:2363-2367) subscribes every member that isn't stale, disposed or closing a cycle, a still-loading promise sender (toSender, src/internal.js:6170) included; for an already-failed member the scan throws before any wait, so the loading member's later settle counts as a change. */
    test("a spawn awaiting [failed task, promise] fails once and is not re-run by the promise settling", async () => {
        /** README: a spawn "re-runs when dependencies change"; internal.js subscribeArray: "Once every member has settled, or one fails, the awaiter subscribes" — a private promise sender settling is not a change of the graph, and the single `await c.suspend(promise)` subscribes to nothing. */
        let runs = 0;
        let errs = 0;
        const r = root((r) => {
            const bad = r.task(() => {
                throw new Error("bad");
            });
            r.spawn(async (cx) => {
                runs++;
                cx.recover(() => {
                    errs++;
                });
                await cx.suspend([bad, Promise.resolve(1)]);
            });
        });
        await settle(20);
        r.dispose();
        expect(runs).toBe(1);
        expect(errs).toBe(1);
    });

    test("control: a spawn awaiting [promise, failed task] fails once and is not re-run", async () => {
        let runs = 0;
        const r = root((r) => {
            const bad = r.task(() => {
                throw new Error("bad");
            });
            r.spawn(async (cx) => {
                runs++;
                cx.recover(() => {});
                await cx.suspend([Promise.resolve(1), bad]);
            });
        });
        await settle(20);
        r.dispose();
        expect(runs).toBe(1);
    });

    test("a sync spawn that waits with callbacks on a promise and settles can do so again in each re-run", async () => {
        const s = signal(0);
        const log = [];
        const r = root((r) => {
            r.spawn((cx) => {
                const n = cx.val(s);
                cx.suspend(Promise.resolve(n), (v) => {
                    log.push(v);
                });
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        c.set(s, 2);
        await settle();
        expect(log).toEqual([0, 1, 2]);
        r.dispose();
    });
});

describe("re-runs and disposal while in flight", () => {
    test("a task re-run in the window between its guard and its continuation settles with the new run only", async () => {
        /** docs/1.0-api.md §2: "Tasks are not held ... its stale continuation's result is discarded anyway." */
        const s = signal(0);
        const ds = [deferred(), deferred()];
        const seen = [];
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                const n = cx.val(s);
                const v = await cx.suspend(ds[n].promise);
                return v + n;
            });
            r.effect((cx) => {
                seen.push(cx.val(t));
            });
        });
        ds[0].resolve(10);
        Promise.resolve().then(() => c.set(s, 1));
        await settle();
        ds[1].resolve(20);
        await settle();
        expect(seen).not.toContain(10);
        expect(t.get()).toBe(21);
        r.dispose();
    });

    test("a task disposed while loading is no longer loading", async () => {
        /** Engine state: a disposed node reports DISPOSED, not LOADING. */
        let g;
        const r = root((r) => {
            g = gate(r);
        });
        g.task.dispose();
        expect(g.task.is(DISPOSED)).toBe(true);
        expect(g.task.is(LOADING)).toBe(false);
        g.resolve(1);
        await settle();
        expect(g.task.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("a spawn disposed while loading is no longer loading, and its continuation never runs", async () => {
        let sp;
        let after = 0;
        const d = deferred();
        const r = root((r) => {
            sp = r.spawn(async (cx) => {
                await cx.suspend(d.promise);
                after++;
            });
        });
        expect(sp.is(LOADING)).toBe(true);
        r.dispose();
        expect(sp.is(LOADING)).toBe(false);
        d.resolve();
        await settle();
        expect(after).toBe(0);
    });

    /** FIXED 2026-11-21, was BUG: a task whose deferred dep changed in flight, and that is disposed by a reader during its settle, is run again after its disposal: its null fn throws a TypeError, and the disposed task reports is(ERROR). The same stale `stale` flag also re-runs a task that a reader already re-ran in that flush, aborting the fresh run's controller (a third run instead of two). Root cause: src/internal.js:3081 and 3097-3100 ComputeProto._settle computes `stale` from settleDeps() before flush(), and after the flush marks the node stale and queues it in COMPUTES without checking that it was disposed, or re-run (its _time moved on), meanwhile. */
    test("a task with a changed deferred dep, disposed by a reader during its settle, is not run again", async () => {
        /** README Stale activation safety: a disposed node never runs again; c.defer(): "If it changed during the fetch, the task re-runs" (once). */
        const s = signal(1);
        const d = deferred();
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                cx.defer(s);
                return cx.suspend(d.promise);
            });
            r.effect((cx) => {
                if (cx.val(t) === "done") {
                    t.dispose();
                }
            });
        });
        c.set(s, 2);
        d.resolve("done");
        await settle();
        expect(t.is(DISPOSED)).toBe(true);
        expect(t.is(ERROR)).toBe(false);
        r.dispose();
    });

    test("control: a task with a changed deferred dep re-runs once after it settles", async () => {
        const s = signal(1);
        const ds = [deferred(), deferred()];
        let runs = 0;
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                const n = runs++;
                cx.defer(s);
                return cx.suspend(ds[n].promise);
            });
            r.effect((cx) => {
                cx.val(t);
            });
        });
        c.set(s, 2);
        ds[0].resolve("a");
        await settle();
        expect(runs).toBe(2);
        ds[1].resolve("b");
        await settle();
        expect(runs).toBe(2);
        expect(t.get()).toBe("b");
        r.dispose();
    });

    test("a settle queued in a batch for a task disposed in the same batch never reaches its readers", async () => {
        let resolve;
        let t;
        const seen = [];
        const r = root((r) => {
            t = r.task((cx) => {
                cx.suspend((res) => {
                    resolve = res;
                });
            });
            r.effect((cx) => {
                seen.push(cx.val(t));
            });
        });
        batch(() => {
            resolve(5);
            t.dispose();
        });
        await settle();
        expect(seen).not.toContain(5);
        expect(t.is(DISPOSED)).toBe(true);
        r.dispose();
    });

    test("after a plain await in a spawn that re-ran, c.version() tells the stale body apart", async () => {
        /** README Manual versioning: "if (c.version() !== version) return; // stale, bail out". */
        const s = signal(0);
        const ds = [deferred(), deferred()];
        const log = [];
        const r = root((r) => {
            r.spawn(async (cx) => {
                const n = cx.val(s);
                const v = cx.version();
                await ds[n].promise;
                log.push(n + (cx.version() === v ? ":current" : ":stale"));
            });
        });
        c.set(s, 1);
        ds[0].resolve();
        ds[1].resolve();
        await settle();
        expect(log).toEqual(["0:stale", "1:current"]);
        r.dispose();
    });

    test("refresh() of a task waiting on another task with a promise await resumes it only from its new run", async () => {
        let g;
        let runs = 0;
        let t;
        const r = root((r) => {
            g = gate(r);
            t = r.task(async (cx) => {
                const n = ++runs;
                const v = await cx.suspend(g.task);
                return v + ":" + n;
            });
            r.effect((cx) => cx.val(t));
        });
        t.refresh();
        g.resolve("v");
        await settle();
        expect(t.get()).toBe("v:2");
        r.dispose();
    });

    describeSrc("engine state", () => {
        test("a task awaited by spawns that are all disposed has no waiters left", async () => {
            let g;
            const r0 = root((r) => {
                g = gate(r);
            });
            const r1 = root((r) => {
                r.spawn(async (cx) => {
                    await cx.suspend(g.task);
                });
                r.spawn((cx) => {
                    cx.suspend(g.task, () => {});
                });
                r.spawn(async (cx) => {
                    await cx.suspend([g.task, g.task]);
                });
            });
            r1.dispose();
            const chan = g.task._chan;
            expect(chan === null || chan._waiters === null).toBe(true);
            g.resolve(1);
            await settle();
            r0.dispose();
        });

        test("a task waiting with callbacks that re-runs leaves one waiter entry on the task it waits on", async () => {
            const s = signal(0);
            let g;
            const r = root((r) => {
                g = gate(r);
                const t = r.task((cx) => {
                    cx.val(s);
                    return cx.suspend(g.task, (v) => v);
                });
                r.effect((cx) => cx.val(t));
            });
            c.set(s, 1);
            c.set(s, 2);
            const waiters = g.task._chan._waiters;
            expect(waiters.length).toBe(3);
            r.dispose();
        });

        test("a spawn re-run while its array await is blocked leaves no waiter behind on the members", async () => {
            const s = signal(0);
            let a;
            let b;
            const r = root((r) => {
                a = gate(r);
                b = gate(r);
                r.spawn(async (cx) => {
                    if (cx.val(s) === 0) {
                        await cx.suspend([a.task, b.task]);
                    }
                });
            });
            c.set(s, 1);
            const wa = a.task._chan === null ? null : a.task._chan._waiters;
            const wb = b.task._chan === null ? null : b.task._chan._waiters;
            expect(wa).toBe(null);
            expect(wb).toBe(null);
            r.dispose();
        });
    });
});

describe("shield and controller", () => {
    test("dispose(true) of a shielded spawn aborts its controller, which plain disposal kept", async () => {
        /** README Shield: "Disposal waits ... its controller is not aborted"; "dispose(true) ... ends every shield under the node, aborts their controllers". */
        let ctrl;
        const d = deferred();
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                ctrl = cx.controller();
                await cx.suspend(d.promise);
            });
        });
        r.dispose();
        expect(ctrl.signal.aborted).toBe(false);
        r.dispose(true);
        expect(ctrl.signal.aborted).toBe(true);
    });

    test("a change during a shielded run does not abort its controller until the deferred re-run starts", async () => {
        /** README Shield: "the re-run waits until the activation ends"; Controller: "aborted when the node re-runs". */
        const s = signal(0);
        const ctrls = [];
        const d = deferred();
        const r = root((r) => {
            r.spawn(async (cx) => {
                const n = cx.val(s);
                ctrls.push(cx.controller());
                if (n === 0) {
                    cx.shield();
                    await cx.suspend(d.promise);
                }
            });
        });
        c.set(s, 1);
        expect(ctrls.length).toBe(1);
        expect(ctrls[0].signal.aborted).toBe(false);
        d.resolve();
        await settle();
        expect(ctrls.length).toBe(2);
        expect(ctrls[0].signal.aborted).toBe(true);
        r.dispose();
    });

    test("c.shield() from a context kept after its run ended does nothing: a change re-runs it at once", async () => {
        /** internal.js shield(): "Outside an activation ... there is nothing to shield". */
        const s = signal(0);
        let kept;
        let runs = 0;
        const r = root((r) => {
            r.spawn((cx) => {
                cx.val(s);
                runs++;
                kept = cx;
            });
        });
        kept.shield();
        c.set(s, 1);
        expect(runs).toBe(2);
        r.dispose();
    });

    test("a shielded spawn's owner re-runs once after the shield ends, and the old spawn finishes first", async () => {
        /** README Shield: "Owners wait ... re-runs once the activation ends, so the old and the new run never overlap." */
        const k = signal(0);
        const d = deferred();
        const log = [];
        const r = root((r) => {
            r.effect((cx) => {
                const n = cx.val(k);
                log.push("owner " + n);
                cx.spawn(async (cx) => {
                    if (n === 0) {
                        cx.shield();
                        await cx.suspend(d.promise);
                        log.push("done " + n);
                    }
                });
            });
        });
        c.set(k, 1);
        c.set(k, 2);
        expect(log).toEqual(["owner 0"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["owner 0", "done 0", "owner 2"]);
        r.dispose();
    });

    test("a task's controller is aborted when the task is disposed after it settled", async () => {
        /** README Controller: "automatically aborted when the node re-runs or is disposed". */
        let ctrl;
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                ctrl = cx.controller();
                return cx.suspend(Promise.resolve(1));
            });
        });
        await settle();
        expect(ctrl.signal.aborted).toBe(false);
        t.dispose();
        expect(ctrl.signal.aborted).toBe(true);
        r.dispose();
    });

    test("a sync compute's controller is aborted when it re-runs", () => {
        const s = signal(0);
        const ctrls = [];
        const r = root((r) => {
            const cmp = r.compute((cx) => {
                cx.val(s);
                ctrls.push(cx.controller());
                return 1;
            });
            r.effect((cx) => cx.val(cmp));
        });
        c.set(s, 1);
        expect(ctrls[0].signal.aborted).toBe(true);
        expect(ctrls[1].signal.aborted).toBe(false);
        r.dispose();
    });

    test("a controller taken in a spawn's fn is aborted when an awaited task in another root is disposed and the spawn re-runs", async () => {
        const s = signal(0);
        const ctrls = [];
        let g;
        const r0 = root((r) => {
            g = gate(r);
        });
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.val(s);
                ctrls.push(cx.controller());
                cx.recover(() => {});
                await cx.suspend(g.task);
            });
        });
        r0.dispose();
        await settle();
        c.set(s, 1);
        expect(ctrls[0].signal.aborted).toBe(true);
        r.dispose();
    });

    test("an abort listener of a disposed spawn sees the spawn already unable to resume", async () => {
        /** README Controller: aborted "before its cleanups run"; Stale safety: a disposed node never resumes. */
        const d = deferred();
        let after = 0;
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.controller().signal.addEventListener("abort", () => d.resolve());
                await cx.suspend(d.promise);
                after++;
            });
        });
        r.dispose();
        await settle();
        expect(after).toBe(0);
    });

    test("a shielded spawn's c.suspend() after dispose(true) never resumes", async () => {
        /** README Shield: dispose(true) "drops each shielded continuation at its next c.suspend()". */
        const ds = [deferred(), deferred()];
        const log = [];
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(ds[0].promise);
                log.push("first");
                await cx.suspend(ds[1].promise);
                log.push("second");
            });
        });
        ds[0].resolve();
        await settle();
        r.dispose(true);
        ds[1].resolve();
        await settle();
        expect(log).toEqual(["first"]);
    });

    test("a shielded spawn disposed while it waits on a task settles with that task, then is torn down", async () => {
        /** README Shield: "The shielded activation keeps going", then the subtree is torn down. */
        const log = [];
        let g;
        const r0 = root((r) => {
            g = gate(r);
        });
        const r = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            r.spawn(async (cx) => {
                cx.shield();
                log.push("got " + (await cx.suspend(g.task)));
            });
        });
        r.dispose();
        expect(log).toEqual([]);
        g.resolve(1);
        await settle();
        expect(log).toEqual(["got 1", "root cleanup"]);
        r0.dispose();
    });
});

describe("c.pending(), c.rejected() and c.defer()", () => {
    test("c.pending(task) after an await subscribes: the spawn runs again when the task settles", async () => {
        /** README: "c.pending(sender) subscribes to a sender and returns true if it is loading." */
        const log = [];
        let g;
        const r = root((r) => {
            g = gate(r);
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                log.push(cx.pending(g.task) ? "loading" : "ready");
            });
        });
        await settle();
        expect(log).toEqual(["loading"]);
        g.resolve(1);
        await settle();
        expect(log).toEqual(["loading", "ready"]);
        r.dispose();
    });

    test("c.pending() of a failed task is false and does not throw", () => {
        /** internal.js pending(): "never throws for an errored task: checking errors is rejected()'s job". */
        let got;
        const r = root((r) => {
            const bad = r.task(() => {
                throw new Error("x");
            });
            r.effect((cx) => {
                got = cx.pending(bad);
            });
        });
        expect(got).toBe(false);
        r.dispose();
    });

    test("c.pending([failed, loading]) is true and does not throw", () => {
        let got;
        let g;
        const r = root((r) => {
            const bad = r.task(() => {
                throw new Error("x");
            });
            g = gate(r);
            r.effect((cx) => {
                got = cx.pending([bad, g.task]);
            });
        });
        expect(got).toBe(true);
        r.dispose();
    });

    test("c.rejected() after an await subscribes: the spawn runs again when the failed task recovers", async () => {
        const s = signal(0);
        const log = [];
        const r = root((r) => {
            const t = r.task((cx) => {
                if (cx.val(s) === 0) {
                    throw new Error("bad");
                }
                return "ok";
            });
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                const err = cx.rejected(t);
                log.push(err ? msg(err) : cx.val(t));
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["bad", "ok"]);
        r.dispose();
    });

    test("a c.defer() read after the first await re-runs the task when it changed during the second", async () => {
        /** README c.defer(): "the dependency is registered at settle time ... If it changed during the fetch, the task re-runs." */
        const s = signal(1);
        const ds = [deferred(), deferred(), deferred(), deferred()];
        let runs = 0;
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                const n = runs++;
                await cx.suspend(ds[n * 2].promise);
                const v = cx.defer(s);
                await cx.suspend(ds[n * 2 + 1].promise);
                return v;
            });
            r.effect((cx) => cx.val(t));
        });
        ds[0].resolve();
        await settle();
        c.set(s, 2);
        ds[1].resolve();
        await settle();
        expect(runs).toBe(2);
        ds[2].resolve();
        ds[3].resolve();
        await settle();
        expect(t.get()).toBe(2);
        r.dispose();
    });

    test("c.defer() in a sync effect falls back to a tracked read", () => {
        /** internal.js defer(): "For sync nodes (FLAG_ASYNC not set), falls back to val()". */
        const s = signal(1);
        const seen = [];
        const r = root((r) => {
            r.effect((cx) => {
                seen.push(cx.defer(s));
            });
        });
        c.set(s, 2);
        expect(seen).toEqual([1, 2]);
        r.dispose();
    });

    test("a deferred dep that is written back to its read value during the fetch does not re-run the task", async () => {
        /** README c.defer(): it re-runs only "If it changed during the fetch". */
        const s = signal(1);
        const d = deferred();
        let runs = 0;
        const r = root((r) => {
            const t = r.task(async (cx) => {
                runs++;
                cx.defer(s);
                return cx.suspend(d.promise);
            });
            r.effect((cx) => cx.val(t));
        });
        c.set(s, 2);
        c.set(s, 1);
        d.resolve("x");
        await settle();
        expect(runs).toBe(1);
        r.dispose();
    });

    test("a deferred dep of a spawn disposed mid-flight is never subscribed: a later write runs nothing", async () => {
        const s = signal(1);
        const d = deferred();
        let runs = 0;
        const r = root((r) => {
            r.spawn(async (cx) => {
                runs++;
                cx.defer(s);
                await cx.suspend(d.promise);
            });
        });
        r.dispose();
        d.resolve();
        await settle();
        c.set(s, 2);
        expect(runs).toBe(1);
    });

    test("zero-arg c.pending() is true right after a c.defer() of a loading task, before any await", () => {
        /** README: c.pending() with no argument counts "a read through c.defer() included". */
        let got;
        let g;
        const r = root((r) => {
            g = gate(r);
            r.spawn((cx) => {
                cx.defer(g.task);
                got = cx.pending();
            });
        });
        expect(got).toBe(true);
        r.dispose();
    });

    test("c.pending(task) in a task's cleanup throws: a context outside its run", () => {
        /** docs/1.0-api.md §2: "Reads and suspends through a context outside its activation throw ... in a cleanup." */
        const s = signal(0);
        let res = "none";
        let g;
        const r = root((r) => {
            g = gate(r);
            const t = r.task((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    try {
                        cx.pending(g.task);
                        res = "ok";
                    } catch (err) {
                        res = "threw";
                    }
                });
                return v;
            });
            r.effect((cx) => cx.val(t));
        });
        c.set(s, 1);
        expect(res).toBe("threw");
        r.dispose();
    });

    test("c.suspend() in a task's cleanup throws: a context outside its run", () => {
        const s = signal(0);
        let res = "none";
        const r = root((r) => {
            const t = r.task((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    try {
                        cx.suspend(Promise.resolve(1));
                        res = "ok";
                    } catch (err) {
                        res = "threw";
                    }
                });
                return v;
            });
            r.effect((cx) => cx.val(t));
        });
        c.set(s, 1);
        expect(res).toBe("threw");
        r.dispose();
    });
});

describe("writes from continuations", () => {
    test("c.set() after an await lands at the step's end: no reader has run by the time it returns", async () => {
        /** Changed 2026-11-23 (snapshot): a continuation step's c.set lands when the step ends, not at once. */
        const s = signal(0);
        const seen = [];
        let after;
        const r = root((r) => {
            r.effect((cx) => {
                seen.push(cx.val(s));
            });
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                cx.set(s, 1);
                after = seen.slice();
            });
        });
        await settle();
        expect(after).toEqual([0]);
        expect(seen).toEqual([0, 1]);
        r.dispose();
    });

    test("c.set() after an await to a signal the spawn read re-runs the spawn", async () => {
        /** Changed 2026-11-23 (snapshot): the write guard is dropped: the writer re-runs (bounded at 3). */
        const s = signal(0);
        let runs = 0;
        const r = root((r) => {
            r.spawn(async (cx) => {
                runs++;
                const v = cx.val(s);
                await cx.suspend(Promise.resolve());
                if (v < 3) {
                    cx.set(s, v + 1);
                }
            });
        });
        await settle(40);
        expect(s.get()).toBe(3);
        expect(runs).toBe(4);
        r.dispose();
    });

    test("two c.set() calls in a batch after an await run their common reader once", async () => {
        const a = signal(0);
        const b = signal(0);
        const seen = [];
        const r = root((r) => {
            r.effect((cx) => {
                seen.push(cx.val(a) + "," + cx.val(b));
            });
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                batch(() => {
                    cx.set(a, 1);
                    cx.set(b, 2);
                });
            });
        });
        await settle();
        expect(seen).toEqual(["0,0", "1,2"]);
        r.dispose();
    });

    test("a task's continuation c.set() to its own dep after an await re-runs it, and it settles", async () => {
        /** Changed 2026-11-23 (snapshot): the write guard is dropped: the task re-runs (bounded at 2). */
        const s = signal(0);
        let runs = 0;
        let t;
        const r = root((r) => {
            t = r.task(async (cx) => {
                runs++;
                const v = cx.val(s);
                await cx.suspend(Promise.resolve());
                if (v < 2) {
                    cx.set(s, v + 1);
                }
                return v;
            });
            r.effect((cx) => cx.val(t));
        });
        await settle(40);
        expect(runs).toBe(3);
        expect(t.is(LOADING)).toBe(false);
        expect(t.get()).toBe(2);
        r.dispose();
    });

    test("a write after an await that disposes the spawn's own root stops the spawn at its next suspend", async () => {
        /** README §2 guard: "The same goes for the continuation's own writes and disposals: they land when the step ends, and its next c.suspend() stops it." */
        const kill = signal(false);
        const log = [];
        let r;
        r = root((r) => {
            r.effect((cx) => {
                if (cx.val(kill)) {
                    r.dispose();
                }
            });
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                cx.set(kill, true);
                log.push("same step");
                await cx.suspend(Promise.resolve());
                log.push("never");
            });
        });
        await settle();
        expect(log).toEqual(["same step"]);
    });

    test("a callback resolved from a spawn's continuation settles the waiting task synchronously", async () => {
        /** internal.js settleOrQueue: at idle a settle is made at once. */
        let resolve;
        let t;
        let seenAfter;
        const r = root((r) => {
            t = r.task((cx) => {
                cx.suspend((res) => {
                    resolve = res;
                });
            });
            r.spawn(async (cx) => {
                await cx.suspend(Promise.resolve());
                resolve(9);
                seenAfter = t.get();
            });
        });
        await settle();
        expect(seenAfter).toBe(9);
        r.dispose();
    });
});

describe("cycles and self-reference", () => {
    test("a spawn waiting on a task that waits on a second task resumes when the chain settles", async () => {
        let g;
        let got;
        const r = root((r) => {
            g = gate(r);
            const mid = r.task(async (cx) => (await cx.suspend(g.task)) + 1);
            r.spawn(async (cx) => {
                got = await cx.suspend(mid);
            });
        });
        g.resolve(1);
        await settle();
        expect(got).toBe(2);
        r.dispose();
    });

    test("a callback-form self await fails the task through onReject instead of hanging", async () => {
        /** README §2: "with callbacks, onReject receives the error". Reading yourself is an ILLEGAL_READ. */
        let t;
        let got = null;
        const r = root((r) => {
            t = r.task(async (cx) => {
                await tick();
                return 0;
            });
        });
        const t2 = r.task((cx) =>
            cx.suspend(
                [Promise.resolve(1)],
                () =>
                    cx.suspend(
                        t2,
                        () => "no",
                        (e) => {
                            got = e;
                            return "self";
                        }
                    )
            )
        );
        await settle();
        expect(t2.get()).toBe("self");
        expect(got !== null).toBe(true);
        r.dispose();
    });
});

describe("more forms", () => {
    test("a callback suspend on a plain value calls back with it after the fn's code", () => {
        /** README §4: a plain value is waited on as a settled sender; "the code after c.suspend() runs first". */
        const log = [];
        const r = root((r) => {
            r.spawn((cx) => {
                cx.suspend(5, (v) => {
                    log.push("cb " + v);
                });
                log.push("after");
            });
        });
        expect(log).toEqual(["after", "cb 5"]);
        r.dispose();
    });

    test("a task fn returning another task makes that task its value", () => {
        /** README §4: "A returned task or resource is the value, as it would be from the fn". */
        let inner;
        let t;
        const r = root((r) => {
            inner = r.task(() => 1);
            t = r.task(() => inner);
        });
        expect(t.get()).toBe(inner);
        expect(t.is(LOADING)).toBe(false);
        r.dispose();
    });

    test("c.controller() inside a setup function is the fn's controller, aborted when the node re-runs", async () => {
        const s = signal(0);
        const pairs = [];
        const r = root((r) => {
            const t = r.task((cx) => {
                cx.val(s);
                const outer = cx.controller();
                cx.suspend(() => {
                    pairs.push([outer, cx.controller()]);
                });
            });
            r.effect((cx) => {
                cx.pending(t);
            });
        });
        c.set(s, 1);
        expect(pairs.length).toBe(2);
        expect(pairs[0][0]).toBe(pairs[0][1]);
        expect(pairs[0][0].signal.aborted).toBe(true);
        r.dispose();
    });

    test("a c.defer() made in a setup listener before resolve re-runs the spawn when it changed before the settle", async () => {
        /** README c.defer(): "the dependency is registered at settle time". */
        const s = signal(1);
        const seen = [];
        let fire;
        const r = root((r) => {
            r.spawn((cx) => {
                cx.suspend((res) => {
                    fire = () => {
                        seen.push(cx.defer(s));
                        cx.set(s, seen[seen.length - 1] + 1);
                        res();
                    };
                });
            });
        });
        fire();
        await settle();
        expect(seen).toEqual([1]);
        fire();
        expect(seen).toEqual([1, 2]);
        r.dispose();
    });

    test("a task failed by an await cycle holds a PANIC Defect with 'Cycle detected'", async () => {
        /** docs/1.0-api.md §4: "'Cycle detected' used to reach the caller as raw values. They are PANICs now." */
        let a;
        let b;
        const r = root((r) => {
            a = r.task(async (cx) => {
                await tick();
                return cx.suspend(b);
            });
            b = r.task(async (cx) => {
                await tick();
                await tick();
                return cx.suspend(a);
            });
        });
        await settle();
        let errA = null;
        let errB = null;
        r.spawn((cx) => {
            errA = cx.rejected(a);
            errB = cx.rejected(b);
        });
        const errs = [errA, errB].filter((e) => e !== null);
        expect(errs.length).toBeGreaterThan(0);
        for (const e of errs) {
            expect(e.type).toBe(PANIC);
            expect(msg(e)).toBe("Cycle detected");
        }
        r.dispose();
    });

    test("two spawns resumed in one tick: the first one's continuation disposing the second waits for the second's step", async () => {
        /** README §2: "A re-run or disposal they cause waits until the continuation's synchronous code has run, up to its next await or its end, and follows at once." */
        const dA = deferred();
        const dB = deferred();
        const log = [];
        let rB;
        rB = root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(dB.promise);
                log.push("b step");
                await cx.suspend(Promise.resolve());
                log.push("b never");
            });
        });
        const rA = root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(dA.promise);
                rB.dispose();
                log.push("a step");
            });
        });
        dA.resolve();
        dB.resolve();
        await settle();
        expect(log).toEqual(["a step", "b step"]);
        rA.dispose();
    });

    test("a spawn's setup reject with a plain string reaches recover as a Defect holding the string", async () => {
        let got = null;
        let reject;
        const r = root((r) => {
            r.spawn((cx) => {
                cx.recover((e) => {
                    got = e;
                });
                cx.suspend((res, rej) => {
                    reject = rej;
                });
            });
        });
        reject("nope");
        expect(got !== null && got.error).toBe("nope");
        expect(typeof got.type).toBe("number");
        r.dispose();
    });

    test("a step callback's c.pending(task) of a loading task is true, and the task's settle runs the node again", async () => {
        const log = [];
        let g;
        const r = root((r) => {
            g = gate(r);
            const ready = r.task(() => 0);
            r.spawn((cx) => {
                cx.suspend(ready, () => {
                    log.push(cx.pending(g.task) ? "loading" : "ready");
                });
            });
        });
        g.resolve(1);
        await settle();
        expect(log).toEqual(["loading", "ready"]);
        r.dispose();
    });
});

describe("staleness across catch blocks and contexts outside the run", () => {
    test("a spawn's catch-block await is dropped when the failed task it caught reloads", async () => {
        /** README Stale activation safety: "stale async results never pollute the current activation, even across complex chains of awaits". */
        const s = signal(0);
        const d = deferred();
        const log = [];
        const r = root((r) => {
            const t = r.task((cx) => {
                if (cx.val(s) === 0) {
                    throw new Error("first");
                }
                return "ok";
            });
            r.spawn(async (cx) => {
                try {
                    log.push(await cx.suspend(t));
                } catch (err) {
                    await cx.suspend(d.promise);
                    log.push("stale catch");
                }
            });
        });
        c.set(s, 1);
        d.resolve();
        await settle();
        expect(log).toEqual(["ok"]);
        r.dispose();
    });

    test("c.suspend() in a spawn's finalizer throws: the run has ended", async () => {
        /** docs/1.0-api.md §2: "Reads and suspends through a context outside its activation throw". */
        let res = "none";
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.finalize(() => {
                    try {
                        cx.suspend(Promise.resolve(1));
                        res = "ok";
                    } catch (err) {
                        res = "threw";
                    }
                });
                await cx.suspend(Promise.resolve());
            });
        });
        await settle();
        expect(res).toBe("threw");
        r.dispose();
    });

    test("c.defer() in a spawn's cleanup throws: a context outside its run", () => {
        const s = signal(0);
        let res = "none";
        const r = root((r) => {
            r.spawn((cx) => {
                cx.val(s);
                cx.cleanup(() => {
                    try {
                        cx.defer(s);
                        res = "ok";
                    } catch (err) {
                        res = "threw";
                    }
                });
            });
        });
        c.set(s, 1);
        expect(res).toBe("threw");
        r.dispose();
    });

    test("control: the same dynamic effect's zero-arg c.pending() ignores the dep it no longer reads", () => {
        const which = signal(0);
        const log = [];
        const r = root((r) => {
            const a = r.task(() => "a");
            const b = r.task((cx) => {
                cx.val(which);
                return cx.suspend(new Promise(() => {}));
            });
            r.effect((cx) => {
                const w = cx.val(which);
                cx.val(a);
                if (w === 0) {
                    cx.val(b);
                }
                log.push(w + ":" + cx.pending());
            });
        });
        c.set(which, 1);
        expect(log).toEqual(["0:true", "1:false"]);
        r.dispose();
    });

    test("an EAGER task with a deferred dep that changed in flight re-runs at its settle without a reader", async () => {
        /** README EAGER: re-evaluates on change without being read; c.defer(): "If it changed during the fetch, the task re-runs." */
        const s = signal(1);
        const ds = [deferred(), deferred()];
        let runs = 0;
        let t;
        const r = root((r) => {
            t = r.task(
                async (cx) => {
                    const n = runs++;
                    const v = cx.defer(s);
                    await cx.suspend(ds[n].promise);
                    return v;
                },
                void 0,
                EAGER
            );
        });
        c.set(s, 2);
        ds[0].resolve();
        await settle();
        expect(runs).toBe(2);
        ds[1].resolve();
        await settle();
        expect(t.get()).toBe(2);
        r.dispose();
    });

    test("a DEFER task awaited in an array from a spawn starts then, and the spawn gets its value", async () => {
        let got;
        const r = root((r) => {
            const t = r.task(async (cx) => cx.suspend(Promise.resolve(4)), void 0, DEFER);
            r.spawn(async (cx) => {
                got = await cx.suspend([t, 1]);
            });
        });
        await settle();
        expect(got).toEqual([4, 1]);
        r.dispose();
    });
});

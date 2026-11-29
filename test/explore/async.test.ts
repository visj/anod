import { describe, test, expect, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect, flush } from "#anod-internal";
import type { Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

const refuse = (error: unknown) => new Defect(error, Defect.Refuse);
const panic = (error: unknown) => new Defect(error, Defect.Panic);

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};
const delay = <T = void>(ms: number, v?: T) => new Promise<T>((r) => setTimeout(() => r(v as T), ms));


describe("stale activations", () => {
    test("task: activations resolved in reverse start order keep only the latest", async () => {
        const s = c.signal(0);
        const ds: Deferred<unknown>[] = [];
        let t!: Task<unknown>;
        const r = c.root((r) => {
            t = r.task(s, (v, c) => {
                const d = deferred();
                ds[v] = d;
                return c.suspend(d.promise, (x) => x);
            });
        });
        for (let i = 1; i <= 3; i++) {
            c.set(s, i);
            c.peek(t);
        }
        expect(ds.length).toBe(4);
        ds[3].resolve("v3");
        await settle();
        expect(c.peek(t)).toBe("v3");
        expect(t.is(Status.Loading)).toBe(false);
        ds[2].resolve("v2");
        ds[1].resolve("v1");
        ds[0].resolve("v0");
        await settle();
        expect(c.peek(t)).toBe("v3");
        expect(t.is(Status.Loading)).toBe(false);
        c.dispose(r);
    });

    test("spawn: 20 rapid re-runs resolved in reverse order run only the last step", async () => {
        const s = c.signal(0);
        const ds: Deferred<unknown>[] = [];
        const done: number[] = [];
        let sp!: Spawn;
        const r = c.root((r) => {
            sp = r.spawn((c) => {
                const v = c.get(s);
                const d = deferred();
                ds[v] = d;
                c.suspend(d.promise, () => {
                    done.push(v);
                });
            });
        });
        for (let i = 1; i < 20; i++) {
            c.set(s, i);
        }
        for (let i = 19; i >= 0; i--) {
            ds[i].resolve();
        }
        await settle();
        expect(done).toEqual([19]);
        expect(sp.is(Status.Loading)).toBe(false);
        c.dispose(r);
    });

    test("c.version(): a raw then-callback (not through c.suspend) can detect that it went stale", async () => {
        const url = c.signal("a");
        const ds: Record<string, Deferred<unknown>> = {};
        const processed: string[] = [];
        const stale: string[] = [];
        const r = c.root((r) => {
            r.spawn((c) => {
                const version = c.version();
                const u = c.get(url);
                const d = deferred();
                ds[u] = d;
                d.promise.then(() => {
                    if (c.version() !== version) {
                        stale.push(u);
                        return;
                    }
                    processed.push(u);
                });
            });
        });
        c.set(url, "b");
        ds.b.resolve();
        ds.a.resolve();
        await settle();
        expect(processed).toEqual(["b"]);
        expect(stale).toEqual(["a"]);
        c.dispose(r);
    });
});

describe("absorbed upstream change while waiting", () => {
    /**
     * BUG. Expected: the spawn neither re-runs nor loses its await when an
     * upstream compute re-evaluates to the same value; it resumes with "ok".
     * Actual: got stays [] forever. EffectProto._receive (src/internal.js:2766-2770)
     * eagerly clears FLAG_LOADING and calls resetChannel on a mere PENDING
     * notification, which removes the spawn's waiter from the task. flushEffects
     * then finds needsUpdate() false, so the spawn never re-runs and never resumes.
     * PORTED to callbacks (2026-11-28).
     */
    test("spawn waiting on a loading task survives an upstream change a compute absorbs", async () => {
        const s = c.signal(1);
        const d = deferred();
        const got: unknown[] = [];
        let sp!: Spawn;
        const r = c.root((r) => {
            const sign = r.compute(s, (v) => v > 0);
            const t = r.task((c) => c.suspend(d.promise, (v) => v));
            sp = r.spawn((c) => {
                c.get(sign);
                c.suspend(t, (v) => {
                    got.push(v);
                });
            });
        });
        c.set(s, 2);
        /** Secondary symptom: the spawn already reports loading=false here. */
        const loadingAfterChange = sp.is(Status.Loading);
        d.resolve("ok");
        await settle();
        expect(got).toEqual(["ok"]);
        expect(loadingAfterChange).toBe(true);
        c.dispose(r);
    });

    /**
     * BUG. Expected: c.controller() is aborted only "when the node re-runs or is
     * disposed" (README). Here the task does neither, so its fetch-like work
     * should finish and the task should settle to 5.
     * Actual: the controller is aborted and the task settles with a FATAL
     * AbortError. ComputeProto._receive (src/internal.js:2483-2485) calls
     * resetChannel (aborting the controller) on a PENDING notification, before
     * anyone knows whether the dep actually changed; resolvePromise then accepts
     * the rejection because needsUpdate() is false (src/internal.js:3689-3698).
     * PORTED to callbacks (2026-11-28).
     */
    test("task controller is not aborted when an upstream compute absorbs the change", async () => {
        const s = c.signal(1);
        const d = deferred();
        let aborted = false;
        let t!: Task<unknown>;
        const r = c.root((r) => {
            const sign = r.compute(s, (v) => v > 0);
            t = r.task((c) => {
                c.get(sign);
                const ctrl = c.controller();
                ctrl.signal.addEventListener("abort", () => {
                    aborted = true;
                    d.reject(new Error("AbortError"));
                });
                return c.suspend(d.promise, (v) => v);
            });
        });
        c.set(s, 2);
        expect(aborted).toBe(false);
        d.resolve(5);
        await settle();
        expect(t.is(Status.Error)).toBe(false);
        expect(c.peek(t)).toBe(5);
        c.dispose(r);
    });

    /**
     * BUG. Expected: the task settles to "done" once its promise resolves.
     * Actual: it stays loading forever. The effect's needsUpdate() walks into
     * the loading task through checkSingle, which finds the dep unchanged and
     * does `node._time = time` (src/internal.js:3471; checkRun does the same at
     * :3578 and :3626). That bumps the in-flight activation's time token, so the
     * c.suspend wrapper (src/internal.js:1326) and resolvePromise
     * (src/internal.js:3666) treat the live activation as stale and drop it.
     * PORTED to callbacks (2026-11-28).
     */
    test("loading task can still settle after a subscriber pulls it through an absorbed change", async () => {
        const s = c.signal(1);
        const d = deferred();
        let t!: Task<unknown>;
        const r = c.root((r) => {
            const sign = r.compute(s, (v) => v > 0);
            t = r.task(sign, (v, c) => c.suspend(d.promise, (x) => x));
            r.effect((c) => {
                c.get(t);
            });
        });
        c.set(s, 2);
        d.resolve("done");
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
        expect(c.peek(t)).toBe("done");
        c.dispose(r);
    });
});

describe("settling to an unchanged value", () => {
    /**
     * BUG. Expected: a spawn awaiting a re-running task resumes when the task
     * settles, even if the new value equals the old one ("Returns when ...
     * settled"). Actual: got stays ["0:same"]; the spawn hangs forever.
     * ComputeProto._settle (src/internal.js:2159) skips the whole block, including
     * settleNotify for _waiters, when value === this._value and FLAG_INIT/ERROR
     * are clear. The waiters are never resolved and FLAG_WAITER stays set.
     * PORTED to callbacks (2026-11-28).
     */
    test("spawn waiting on a re-running task resumes when it settles to its previous value", async () => {
        const s = c.signal(0);
        const x = c.signal(0);
        const ds: Deferred<unknown>[] = [];
        const got: string[] = [];
        let t!: Task<string>;
        const r = c.root((r) => {
            t = r.task(s, (v, c) => {
                const d = deferred();
                ds.push(d);
                return c.suspend(d.promise, () => "same");
            });
            r.spawn((c) => {
                const tag = c.get(x);
                c.suspend(t, (v) => {
                    got.push(tag + ":" + v);
                });
            });
        });
        ds[0].resolve();
        await settle();
        expect(got).toEqual(["0:same"]);
        /** Re-run the task (pulled through the spawn's subscription). */
        c.set(s, 1);
        await settle();
        expect(t.is(Status.Loading)).toBe(true);
        /** Re-run the spawn so it awaits the loading task. */
        c.set(x, 1);
        await settle();
        ds[1].resolve();
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
        expect(got).toEqual(["0:same", "1:same"]);
        c.dispose(r);
    });

    /**
     * BUG. Expected: resolving a callback-suspend task with a value equal to its
     * seed still settles it, notifies, and resolves waiters (the promise path
     * does, because FLAG_INIT is kept until settle). Actual: the awaiting spawn
     * hangs. The callback branch of ComputeProto._update clears FLAG_INIT early
     * (src/internal.js:2420), so _settle's `value !== this._value || flag & FLAG_INIT`
     * check (src/internal.js:2159) is false and nothing is delivered.
     * PORTED to callbacks (2026-11-28).
     */
    test("callback-suspend task resolving to its seed value still resolves waiters", async () => {
        let resolveCb!: (value: unknown) => void;
        let t!: Task<number>;
        const got: unknown[] = [];
        const r = c.root((r) => {
            t = r.task((c) => {
                c.suspend((res) => {
                    resolveCb = res;
                });
            }, 0);
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    got.push(v);
                });
            });
        });
        expect(t.is(Status.Loading)).toBe(true);
        resolveCb(0);
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
        expect(got).toEqual([0]);
        c.dispose(r);
    });

    /**
     * Expected: a dep that changed while a soft-shielded run was in
     * flight re-runs the task once it settles, even when it settles to
     * the value it had, so runs reaches 3.
     * PORTED to callbacks (2026-11-28).
     */
    test("a soft shield: a dep that changed during the wait re-runs the task even if the result is unchanged", async () => {
        const token = c.signal("t1");
        const ds: Deferred<unknown>[] = [];
        let runs = 0;
        const r = c.root((r) => {
            const t = r.task((c) => {
                runs++;
                c.get(token);
                c.shield();
                const d = deferred();
                ds.push(d);
                return c.suspend(d.promise, () => "ok");
            });
            r.effect((c) => {
                c.get(t);
            });
        });
        ds[0].resolve();
        await settle();
        c.set(token, "t2");
        await settle();
        expect(runs).toBe(2);
        /** Change it again while activation 2 is in flight. */
        c.set(token, "t3");
        ds[1].resolve();
        await settle();
        expect(runs).toBe(3);
        c.dispose(r);
    });
});

describe("c.pending / c.rejected", () => {
    /**
     * BUG. Expected (README "Async state checks"): the documented
     * `if (c.loading(t)) ...; const err = c.error(t); ...` pattern reaches
     * the error branch. Actual: c.loading() throws the task's error, so the
     * effect crashes (here into the root's recover) and "error:boom" is never
     * logged. pending() reads through this.get(task) (src/internal.js:1626 and
     * :1633), and val() rethrows FLAG_ERROR senders.
     * PORTED to callbacks (2026-11-28).
     */
    test("c.loading() on a rejected task returns false instead of throwing", async () => {
        const log: string[] = [];
        const errors = [];
        const r = c.root((r) => {
            r.recover((e) => {
                errors.push(e);
                return true;
            });
            const t = r.task((c) =>
                c.suspend(tick(), () => {
                    throw new Error("boom");
                })
            );
            r.effect((c) => {
                if (c.loading(t)) {
                    log.push("loading");
                    return;
                }
                const err = c.error(t);
                if (err) {
                    log.push("error:" + (err.error as Error).message);
                    return;
                }
                log.push("data");
            });
        });
        await settle();
        expect(errors.length).toBe(0);
        expect(log).toEqual(["loading", "error:boom"]);
        c.dispose(r);
    });

});

describe("callback suspend", () => {
    /**
     * BUG. Expected: calling resolve(42) synchronously inside the setup function
     * settles the task to 42. Actual: t.get() is undefined. _settle(42) runs
     * while _update is still on the stack; when the body returns, FLAG_LOADING
     * is already clear so the callback early-return (src/internal.js:2419) is
     * skipped and the ASYNC_SYNC tail writes the body's return value
     * (undefined) over the settled value (src/internal.js:2443-2444).
     */
    test("task: resolve() called synchronously in the setup fn keeps the resolved value", () => {
        let t!: Task<void>;
        const r = c.root((r) => {
            t = r.task((c) => {
                c.suspend((res) => res(42));
            });
        });
        expect(t.is(Status.Loading)).toBe(false);
        expect(c.peek(t)).toBe(42);
        c.dispose(r);
    });

    /**
     * BUG. Same root cause as above, error flavour: error=true but the error POJO
     * is replaced by undefined (src/internal.js:2440-2441 writes `value` while
     * FLAG_ERROR is still set).
     */
    test("task: reject() called synchronously in the setup fn keeps the error object", () => {
        let t!: Task<void>;
        const r = c.root((r) => {
            t = r.task((c) => {
                c.suspend((res, rej) => rej("bad"));
            });
        });
        expect(t.is(Status.Error)).toBe(true);
        expect(c.peek(t)).toEqual(panic("bad"));
        c.dispose(r);
    });

    /**
     * BUG. Expected: inside batch(), writes stay deferred until the batch ends.
     * Actual: after creating a task whose callback resolves synchronously,
     * s.set(1) applies immediately. ComputeProto._settle calls flush()
     * unconditionally (src/internal.js:2189), even when not IDLE, and flush's
     * finally sets IDLE = true (src/internal.js:4360), ending the enclosing
     * batch early.
     */
    test("a task resolving synchronously inside batch() does not end the batch early", () => {
        const s = c.signal(0);
        let inside;
        const r = c.root((r) => {
            c.batch(() => {
                r.task((c) => {
                    c.suspend((res) => res(1));
                });
                c.set(s, 1);
                inside = c.peek(s);
            });
        });
        expect(inside).toBe(0);
        expect(c.peek(s)).toBe(1);
        c.dispose(r);
    });

    /**
     * BUG. Expected: creating such a task from an effect re-run works and the
     * task settles to 1. Actual: the task's value is a FATAL TypeError
     * "null is not an object (evaluating 'node._flag')" from the engine's own
     * flushEffects. The re-entrant flush() from ComputeProto._settle
     * (src/internal.js:2189) re-drains RECEIVERS from index 0 while the outer
     * flushEffects has already nulled those slots (src/internal.js:4235-4238).
     */
    test("a task resolving synchronously while created inside an effect re-run settles cleanly", () => {
        const s = c.signal(0);
        let t!: Task<void>;
        const r = c.root((r) => {
            r.effect((c) => {
                c.get(s);
            });
            r.effect((c) => {
                if (c.get(s) === 1) {
                    t = c.task((tc) => {
                        tc.suspend((res) => res(1));
                    });
                }
            });
        });
        c.set(s, 1);
        expect(t.is(Status.Error)).toBe(false);
        expect(c.peek(t)).toBe(1);
        c.dispose(r);
    });
});

describe("shield", () => {
    /**
     * BUG. Expected (README: "if the node was marked stale during the lock, it
     * automatically re-runs with the fresh values"): runs is ["a", "b"].
     * Actual: ["a"]; the "b" update is lost. contextSet on the IDLE path clears
     * FLAG_STALE | FLAG_PENDING on the calling node (src/internal.js:2070), wiping
     * the stale mark that the lock had deferred, so EffectProto._settle sees no
     * staleness. guardedAssign does the same at src/internal.js:2016.
     * c.lock() is c.shield(true) since D10, and the mid-flight unlock() test
     * that stood here went with unlock().
     * PORTED to callbacks (2026-11-28).
     */
    test("shielded spawn: c.set() to an unrelated signal does not erase the deferred re-run", async () => {
        const list = c.signal("a");
        const status = c.signal("idle");
        const runs: string[] = [];
        const ds: Deferred<unknown>[] = [];
        const r = c.root((r) => {
            r.spawn((c) => {
                const v = c.get(list);
                runs.push(v);
                c.shield(true);
                const d = deferred();
                ds.push(d);
                c.suspend(d.promise, () => {
                    c.set(status, "saved:" + v);
                });
            });
        });
        c.set(list, "b");
        ds[0].resolve();
        await settle();
        expect(c.peek(status)).toBe("saved:a");
        expect(runs).toEqual(["a", "b"]);
        c.dispose(r, true);
    });
});

describe("c.controller()", () => {
    /**
     * BUG. Expected: every controller handed out by c.controller() "is
     * automatically aborted when the node re-runs or is disposed". Actual: only
     * the last one is aborted; the first is silently dropped and never aborted.
     * controller() overwrites channel._controller (src/internal.js:1565), which
     * holds a single controller.
     * PORTED to callbacks (2026-11-28).
     */
    test("every controller created in one activation is aborted on re-run", async () => {
        const s = c.signal(0);
        const ctrls: AbortController[] = [];
        const r = c.root((r) => {
            r.spawn((c) => {
                c.get(s);
                ctrls.push(c.controller(), c.controller());
                c.suspend(new Promise(() => {}), () => {});
            });
        });
        c.set(s, 1);
        expect(ctrls[1].signal.aborted).toBe(true);
        expect(ctrls[0].signal.aborted).toBe(true);
        c.dispose(r);
    });
});

describe("c.suspend([...])", () => {
    test("mixed array of a channel a post has written and a loading task resolves once both settle", async () => {
        const res = c.channel("r0");
        const dr = deferred();
        let out = null;
        c.post(res, (cx) => {
            cx.set(res, "r0");
            cx.suspend(dr.promise, (v) => {
                cx.set(res, v);
            });
        });
        const r = c.root((r) => {
            const t = r.task((c) => c.suspend(delay(5), () => "T"));
            r.spawn((c) => {
                c.suspend([res, t], (v) => {
                    out = v;
                });
            });
        });
        await delay(15);
        expect(out).toBeNull();
        dr.resolve("R");
        await settle();
        expect(out).toEqual(["R", "T"]);
        c.dispose(r);
    });

    test("control: a spawn that catches a single-task rejection re-runs when the task recovers", async () => {
        const ok = c.signal(false);
        const log: string[] = [];
        const r = c.root((r) => {
            const b = r.task((c) => {
                const v = c.get(ok);
                return c.suspend(delay(5), () => {
                    if (!v) {
                        throw new Error("nope");
                    }
                    return "B";
                });
            });
            r.spawn((c) => {
                c.suspend(
                    b,
                    (v) => {
                        log.push(v);
                    },
                    (e) => {
                        log.push("err");
                    }
                );
            });
        });
        await delay(20);
        expect(log).toEqual(["err"]);
        c.set(ok, true);
        await delay(20);
        expect(log).toEqual(["err", "B"]);
        c.dispose(r);
    });

    /**
     * BUG. Expected: same as the single-task control above. The spawn caught the
     * rejection, so it should be subscribed to the tasks and re-run when b
     * recovers: ["err", "AB"]. Actual: ["err"]. _stepArray's error branch
     * (src/internal.js:1486-1488) rejects without subscribing, and
     * settleNotify skipped subscribing because the awaiter had FLAG_BLOCKED
     * (src/internal.js:3817-3821). FLAG_BLOCKED is also left set, since only the
     * success path clears it (src/internal.js:1495).
     * PORTED to callbacks (2026-11-28).
     */
    test("spawn that catches an array rejection re-runs when the rejected task recovers", async () => {
        const ok = c.signal(false);
        const log: string[] = [];
        const r = c.root((r) => {
            const a = r.task((c) => c.suspend(tick(), () => "A"));
            const b = r.task((c) => {
                const v = c.get(ok);
                return c.suspend(delay(5), () => {
                    if (!v) {
                        throw new Error("nope");
                    }
                    return "B";
                });
            });
            r.spawn((c) => {
                c.suspend(
                    [a, b],
                    ([x, y]) => {
                        log.push(x + y);
                    },
                    (e) => {
                        log.push("err");
                    }
                );
            });
        });
        await delay(20);
        expect(log).toEqual(["err"]);
        c.set(ok, true);
        await delay(20);
        expect(log).toEqual(["err", "AB"]);
        c.dispose(r);
    });

    /**
     * BUG. Expected: as with a single task (whose fast path subscribes before
     * throwing), catching an already-rejected array member still leaves the
     * spawn subscribed, so it re-runs on recovery: ["err", "AB"]. Actual:
     * ["err"]. The synchronous scan in _suspendArray throws on the first errored
     * task (src/internal.js:1440-1441) before the subscribe loop
     * (src/internal.js:1446-1450) runs.
     * PORTED to callbacks (2026-11-28).
     */
    test("fast path: catching an already-rejected array member keeps the spawn subscribed", async () => {
        const ok = c.signal(false);
        const log: string[] = [];
        const r = c.root((r) => {
            const a = r.task((c) => c.suspend(tick(), () => "A"));
            const b = r.task((c) => {
                const v = c.get(ok);
                return c.suspend(tick(), () => {
                    if (!v) {
                        throw new Error("nope");
                    }
                    return "B";
                });
            });
            r.spawn((c) => {
                c.suspend(delay(5), () => {
                    c.suspend(
                        [a, b],
                        ([x, y]) => {
                            log.push(x + y);
                        },
                        (e) => {
                            log.push("err");
                        }
                    );
                });
            });
        });
        await delay(20);
        expect(log).toEqual(["err"]);
        c.set(ok, true);
        await delay(20);
        expect(log).toEqual(["err", "AB"]);
        c.dispose(r);
    });

    /**
     * BUG. Expected: after an abandoned array await, the next activation's
     * single-task await subscribes as usual, so a later change to the task
     * re-runs the spawn: [2, 3]. Replacing `[slow]` with `slow` gives [2, 3].
     * Actual: [2]. _suspendArray sets FLAG_BLOCKED (src/internal.js:1452); when
     * the spawn re-runs, resetChannel drops the walk, but FLAG_BLOCKED survives
     * (EffectProto._receive/_update never clear it). settleNotify then skips
     * subscribe() for the blocked awaiter (src/internal.js:3817-3821) and also
     * skips _receive for blocked subs (src/internal.js:3830, :3842).
     * PORTED to callbacks (2026-11-28).
     */
    test("FLAG_BLOCKED from an abandoned array wait does not break later task subscriptions", async () => {
        const mode = c.signal(0);
        const tv = c.signal(1);
        const log: number[] = [];
        const r = c.root((r) => {
            const slow = r.task(() => new Promise(() => {}));
            const t = r.task((c) => {
                const v = c.get(tv);
                return c.suspend(tick(), () => v);
            });
            r.spawn((c) => {
                if (c.get(mode) === 0) {
                    c.suspend([slow], () => {});
                    return;
                }
                c.suspend(t, (v) => {
                    log.push(v);
                });
            });
        });
        await settle();
        c.batch(() => {
            c.set(mode, 1);
            c.set(tv, 2);
        });
        await settle();
        expect(log).toEqual([2]);
        c.set(tv, 3);
        await settle();
        expect(log).toEqual([2, 3]);
        c.dispose(r);
    });

    /**
     * BUG. Expected: a disposed task in the array makes the await reject, as it
     * does when awaiting that task alone ("Awaited task was disposed" /
     * ILLEGAL_READ). Actual: the await resolves with ["A", null]. The disposed
     * task was not the one holding the waiter, and _stepArray never checks
     * FLAG_DISPOSED; it reads the nulled _value (src/internal.js:1476-1490).
     * PORTED to callbacks (2026-11-28).
     */
    test("a task disposed while an array wait is pending does not resolve as null", async () => {
        const da = deferred();
        let out: unknown = "none";
        const errors = [];
        let b!: Task<string>;
        const r = c.root((r) => {
            const a = r.task((c) => c.suspend(da.promise, (v) => v));
            b = r.task((c) => c.suspend(tick(), () => "B"));
            r.spawn((c) => {
                c.recover((e) => {
                    errors.push(e);
                    return true;
                });
                c.suspend([a, b], (v) => {
                    out = v;
                });
            });
        });
        await settle();
        c.dispose(b);
        da.resolve("A");
        await settle();
        expect(out).toBe("none");
        expect(errors.length).toBe(1);
        c.dispose(r);
    });
});

describe("c.suspend() inputs", () => {
    /**
     * Was a bug (medium), when c.suspend() returned a promise: a wait on a
     * minimal thenable, whose then() returns undefined, gave undefined
     * and threw the thenable's value away. The callback form hands
     * onResolve what the thenable resolves with, as `.then()` does.
     */
    test("c.suspend(thenable, onResolve) gets the thenable's value", async () => {
        let got: unknown = "none";
        const r = c.root((r) => {
            r.spawn((c) => {
                c.suspend(
                    {
                        then(res: (value: number) => void) {
                            res(5);
                        }
                    } as PromiseLike<number>,
                    (v) => {
                        got = v;
                    }
                );
            });
        });
        await settle();
        expect(got).toBe(5);
        c.dispose(r);
    });

    /**
     * BUG (medium; types vs implementation). types/internal.d.ts:359-362 (and
     * the SpawnContext copy at :386-389), re-exported publicly by
     * types/index.d.ts, declare `suspend(sender, onResolve, onReject?): void`.
     * The implementation (src/internal.js:1262) takes one argument and ignores
     * the callbacks, so onResolve is never called.
     * PORTED to callbacks (2026-11-28).
     */
    test("c.suspend(task, onResolve) calls onResolve as the public types declare", async () => {
        const got: number[] = [];
        const r = c.root((r) => {
            const t = r.task((c) => c.suspend(tick(), () => 9));
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    got.push(v);
                });
            });
        });
        await settle();
        expect(got).toEqual([9]);
        c.dispose(r);
    });

    /**
     * BUG (medium). Expected: awaiting yourself is rejected like
     * c.get(self) ("Cannot read a disposed node or yourself"). Actual: the task
     * registers itself as its own waiter and deadlocks, loading forever with no
     * error. _suspendTask (src/internal.js:1368-1372) only checks FLAG_DISPOSED,
     * not `taskNode === node`.
     * PORTED to callbacks (2026-11-28).
     */
    test("a task waiting on itself fails instead of deadlocking", async () => {
        let t!: Task<string>;
        let caught: Defect | null = null;
        const r = c.root((r) => {
            t = r.task((c) => {
                const onReject = (e: Defect) => {
                    caught = e;
                    return "caught";
                };
                return c.suspend(tick(), () => c.suspend(t, (v) => v, onReject), onReject);
            }, "seed");
        });
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
        expect(caught).not.toBeNull();
        c.dispose(r);
    });
});

describe("errors across steps", () => {
    /**
     * BUG. Expected: c.panic(val) yields `{ error: val, type: PANIC }`, as it does
     * in a sync task. Actual: after an await the task holds
     * `{ error: { error: "bad", type: PANIC }, type: FATAL }`: the PANIC is
     * reclassified as FATAL. resolvePromise's reject path calls node._error(err)
     * (src/internal.js:3698), and ComputeProto._error always wraps as FATAL
     * (src/internal.js:2225-2228) without checking FLAG_PANIC.
     * PORTED to callbacks (2026-11-28).
     */
    test("task: a throw in a step keeps the PANIC type", async () => {
        let t!: Task<never>;
        const r = c.root((r) => {
            t = r.task((c) =>
                c.suspend(tick(), () => {
                    throw "bad";
                })
            );
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        expect(c.peek(t)).toEqual(panic("bad"));
        c.dispose(r);
    });

    /**
     * BUG. Same root cause for spawns: the recover handler receives a FATAL
     * wrapping the PANIC POJO, so `err.type === PANIC` branches never fire
     * (EffectProto._error, src/internal.js:2710-2713).
     * PORTED to callbacks (2026-11-28).
     */
    test("spawn: a throw in a step reaches recover as PANIC", async () => {
        const errors: Defect<unknown>[] = [];
        const r = c.root((r) => {
            r.spawn((c) => {
                c.recover((e) => {
                    errors.push(e);
                    return true;
                });
                c.suspend(tick(), () => {
                    throw "bad";
                });
            });
        });
        await settle();
        expect(errors).toEqual([panic("bad")]);
        c.dispose(r);
    });

    test("task: c.refuse() in a step settles as a REFUSE error", async () => {
        let t!: Task<Defect<string>>;
        const r = c.root((r) => {
            t = r.task((c) => c.suspend(tick(), () => c.refuse("nope")));
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        expect(c.peek(t)).toEqual(refuse("nope"));
        c.dispose(r);
    });

    test("disposing a waited-on task delivers a PANIC error to the waiting spawn", async () => {
        const errors: Defect[] = [];
        let after = false;
        let t!: Task<unknown>;
        const r = c.root((r) => {
            t = r.task(() => new Promise(() => {}));
            r.spawn((c) => {
                c.recover((e) => {
                    errors.push(e);
                    return true;
                });
                c.suspend(t, () => {
                    after = true;
                });
            });
        });
        c.dispose(t);
        await settle();
        expect(errors.length).toBe(1);
        expect(errors[0].type).toBe(Defect.Panic);
        expect((errors[0].error as Error).message).toBe("Awaited task was disposed");
        expect(after).toBe(false);
        c.dispose(r);
    });

    test("a rejection arriving after root dispose reaches no recover handler", async () => {
        const errors = [];
        const d = deferred();
        const r = c.root((r) => {
            r.recover((e) => {
                errors.push(e);
                return true;
            });
            r.spawn((c) => {
                c.recover((e) => {
                    errors.push(e);
                    return true;
                });
                c.suspend(d.promise, () => {});
            });
        });
        c.dispose(r);
        d.reject(new Error("late"));
        await settle();
        expect(errors.length).toBe(0);
    });
});

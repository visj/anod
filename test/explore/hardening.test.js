import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";

/**
 * Second hardening round, on master after fix/all was merged. Every
 * numbered describe block is one bug in bugs/23-* .. bugs/38-*, and
 * every test in it fails on master. A comment above each test gives
 * the expected and the actual behavior; the README of the bug has the
 * root cause.
 *
 * The D blocks test decided design questions (bugs/design/README.md).
 * A few D9 tests guard the new mechanism and pass on master too.
 *
 * Imports come from source, like graph.test.js, because a few tests
 * check subscriber lists, whose field names are mangled in dist.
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

/** Counts occurrences of `node` in `sender`'s subscriber list. */
function subCount(sender, node) {
    let count = 0;
    if (sender._sub1 === node) {
        count++;
    }
    if (sender._subs !== null) {
        for (let i = 0; i < sender._subs.length; i += 2) {
            if (sender._subs[i] === node) {
                count++;
            }
        }
    }
    return count;
}

/** Collects `_dep1` + `_deps` of a receiver. */
function depsOf(node) {
    const out = [];
    if (node._dep1 !== null) {
        out.push(node._dep1);
    }
    if (node._deps !== null) {
        for (let i = 0; i < node._deps.length; i += 2) {
            out.push(node._deps[i]);
        }
    }
    return out;
}

describeSrc("24: reads after a loading callback suspend corrupt dependency links", () => {
    /**
     * `e` reads two deps, calls c.suspend(task, onResolve) on a loading
     * task, then reads `b`. The read of `b` goes through subscribe()
     * while the setup run keeps its deps in DSTACK, so the slice at the
     * end of the run overwrites the `_deps` that subscribe() created.
     * `b` keeps a pair for `e` that points at `a2`'s slot. Disposing a
     * sibling of `e` in `b` repoints that slot, and disposing `e` then
     * unlinks `r2` from `a2` instead of `e`.
     *
     * Expected: both r1 and r2 run on a2.set(1).
     * Actual: only r1 runs; r2 is deaf to a2 for good.
     */
    test("reading after c.suspend(task, onResolve) does not deafen an unrelated effect", () => {
        const t = c.task((cx) => cx.suspend(new Promise(() => {})));
        const a = signal(0);
        const a2 = signal(0);
        const b = signal(0);
        const log = [];
        c.effect((cx) => {
            cx.get(a2);
            log.push("r1");
        });
        c.effect((cx) => {
            cx.get(a2);
            log.push("r2");
        });
        c.effect((cx) => {
            cx.get(b);
        });
        const o2 = c.effect((cx) => {
            cx.get(b);
        });
        const e = c.spawn((cx) => {
            cx.get(a);
            cx.get(a2);
            cx.suspend(t, () => {});
            cx.get(b);
        });
        o2.dispose();
        e.dispose();
        log.length = 0;
        c.set(a2, 1);
        expect(log).toEqual(["r1", "r2"]);
    });

    /** Same, with the setup-function form in a sync effect (ComputeContext declares it). */
    test("reading after c.suspend(setupFn) in a sync effect does not deafen an unrelated effect", () => {
        const a = signal(0);
        const a2 = signal(0);
        const b = signal(0);
        const log = [];
        c.effect((cx) => {
            cx.get(a2);
            log.push("r1");
        });
        c.effect((cx) => {
            cx.get(a2);
            log.push("r2");
        });
        c.effect((cx) => {
            cx.get(b);
        });
        const o2 = c.effect((cx) => {
            cx.get(b);
        });
        const e = c.effect((cx) => {
            cx.get(a);
            cx.get(a2);
            cx.suspend(() => {});
            cx.get(b);
        });
        o2.dispose();
        e.dispose();
        log.length = 0;
        c.set(a2, 1);
        expect(log).toEqual(["r1", "r2"]);
    });

    /** Same, with c.loading() as the read after the suspend, in a task. */
    test("c.loading() after c.suspend(setupFn) in a task does not deafen an unrelated effect", () => {
        const a = signal(0);
        const a2 = signal(0);
        const b = signal(0);
        const log = [];
        c.effect((cx) => {
            cx.get(a2);
            log.push("r1");
        });
        c.effect((cx) => {
            cx.get(a2);
            log.push("r2");
        });
        c.effect((cx) => {
            cx.get(b);
        });
        const o2 = c.effect((cx) => {
            cx.get(b);
        });
        const t = c.task((cx) => {
            cx.get(a);
            cx.get(a2);
            cx.suspend(() => {});
            cx.loading(b);
        });
        o2.dispose();
        t.dispose();
        log.length = 0;
        c.set(a2, 1);
        expect(log).toEqual(["r1", "r2"]);
    });

    /**
     * With one dep read before the suspend, the setup run ends with
     * FLAG_SINGLE set while subscribe() has put `cmp` in `_deps`. A pull
     * through checkSingle then only looks at `a`.
     *
     * Expected: s.set(2) changes `cmp`, so the task re-runs (loading).
     * Actual: the task is not re-run and stays at its old value.
     */
    test("a task re-runs when a compute it read after a loading callback suspend changes", async () => {
        const a = signal(1);
        const s = signal(1);
        const cmp = c.compute((cx) => cx.get(s) * 10);
        let runs = 0;
        let resolve;
        const t = c.task((cx) => {
            runs++;
            cx.get(a);
            cx.suspend((res) => {
                resolve = res;
            });
            cx.get(cmp);
        });
        resolve("v1");
        await settle();
        c.effect((cx) => {
            cx.get(t);
        });
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(runs).toBe(2);
        expect(t.is(Status.Loading)).toBe(true);
    });

    /**
     * Expected: disposing the spawn removes it from `x`'s subscriber list.
     * Actual: `x` still lists the disposed spawn, which is not in the
     * spawn's own deps, so clearDeps never reaches it.
     */
    test("a disposed spawn is not left in the subscribers of a sender it read after a loading suspend", () => {
        const t = c.task((cx) => cx.suspend(new Promise(() => {})));
        const a = signal(1);
        const b = signal(2);
        const x = signal(3);
        const e = c.spawn((cx) => {
            cx.get(a);
            cx.get(b);
            cx.suspend(t, () => {});
            cx.get(x);
        });
        expect(depsOf(e).includes(x)).toBe(true);
        e.dispose();
        expect(subCount(x, e)).toBe(0);
    });

    /**
     * Expected: one subscription per sender, whatever the number of re-runs.
     * Actual: each re-run adds another entry for `e` in `b`'s list.
     */
    test("re-runs do not pile up subscriptions to a sender read after a loading suspend", async () => {
        const t = c.task((cx) => cx.suspend(new Promise(() => {})));
        const a = signal(0);
        const b = signal(0);
        c.effect((cx) => {
            cx.get(b);
        });
        const e = c.spawn((cx) => {
            cx.get(a);
            cx.suspend(t, () => {});
            cx.get(b);
        });
        for (let i = 1; i <= 3; i++) {
            c.set(a, i);
        }
        expect(subCount(b, e)).toBe(1);
    });
});

/** c.lock() is c.shield() since D10; see bugs/25-sync-lock. */
describe("25: c.lock() is never released when an activation finishes synchronously", () => {
    /**
     * README: lock() "prevents the node from re-running until the
     * current activation completes". A sync effect's activation
     * completes when its fn returns.
     * Expected: 3 runs. Actual: 1; FLAG_SHIELD is only cleared by _settle.
     */
    test("a sync effect that locks re-runs on the next change", () => {
        const s = signal(0);
        let runs = 0;
        c.effect((cx) => {
            cx.get(s);
            cx.shield();
            runs++;
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(runs).toBe(3);
    });

    /**
     * README: a locked node "is disposed once it completes".
     * Expected: the cleanup runs when the root is disposed.
     * Actual: _dispose only sets FLAG_DISPOSED and waits for a settle
     * that never comes, so the cleanup never runs.
     */
    test("a sync effect that locks is disposed with its owner", () => {
        let cleaned = 0;
        const r = root((r) => {
            r.effect((cx) => {
                cx.shield();
                cx.cleanup(() => {
                    cleaned++;
                });
            });
        });
        r.dispose();
        expect(cleaned).toBe(1);
    });

    /** Expected: 2 runs. Actual: 1. */
    test("a spawn whose body returns synchronously after lock() re-runs", async () => {
        const s = signal(0);
        let runs = 0;
        c.spawn((cx) => {
            cx.get(s);
            cx.shield();
            runs++;
        });
        c.set(s, 1);
        await settle();
        expect(runs).toBe(2);
    });

    /**
     * The task test this block had is gone: tasks can't shield (D10).
     * In its place, the same leak through a throw. Expected: the owner's
     * recover handler takes the error and the effect is disposed, as
     * without the lock. Actual: the teardown finds the lock and only
     * marks the effect, so its cleanup never runs.
     */
    test("a sync effect that locks and throws is disposed", () => {
        let cleaned = 0;
        root((r) => {
            r.recover(() => true);
            r.effect((cx) => {
                cx.cleanup(() => cleaned++);
                cx.shield();
                throw new Error("boom");
            });
        });
        expect(cleaned).toBe(1);
    });
});

describeSrc("27: a callback that settles synchronously ends a spawn's activation mid-body", () => {
    /**
     * README: finalize "runs at the end of _this_ run".
     * Expected: the body finishes first. Actual: EffectProto._settle runs
     * inside the setup function, and runs the finalizers there.
     */
    test("finalize runs after the body when the callback resolves synchronously", () => {
        const order = [];
        c.spawn((cx) => {
            cx.finalize(() => order.push("finalize"));
            cx.suspend((res) => res(1));
            order.push("body");
        });
        expect(order).toEqual(["body", "finalize"]);
    });

    /**
     * A synchronous reject disposes the spawn from inside its own fn.
     * The deps of a setup run are still in DSTACK at that point, so
     * clearDeps misses them, and the end of the run then attaches them
     * to the disposed node.
     * Expected: `b` does not list the disposed spawn. Actual: it does.
     */
    test("a spawn disposed by a synchronous reject does not stay subscribed to its deps", () => {
        const a = signal(0);
        const b = signal(0);
        let sp;
        try {
            root((r) => {
                r.spawn((cx) => {
                    /** Taken from the context: the creation may throw. */
                    sp = cx._node;
                    cx.get(a);
                    cx.get(b);
                    cx.suspend((res, rej) => rej(new Error("x")));
                });
            });
        } catch (err) {
            /* whether the reject reaches the creator is a design question */
        }
        expect(sp.is(Status.Disposed)).toBe(true);
        expect(subCount(b, sp)).toBe(0);
        expect(depsOf(sp)).toEqual([]);
    });

    /**
     * D7: a reject that runs before the fn returns fails the run like a
     * throw in the body, so the error reaches the creator instead of
     * being dropped. Since D9 it is held until the fn returns.
     */
    test("a synchronous reject reaches the creator, as a throw in the body does", () => {
        let thrown = null;
        try {
            root((r) => {
                r.spawn((cx) => {
                    cx.suspend((res, rej) => rej(new Error("x")));
                });
            });
        } catch (err) {
            thrown = err;
        }
        expect(thrown).toBeInstanceOf(Defect);
        expect(thrown.error.message).toBe("x");
    });

    /** The recover handler sees the reject, as it would see a throw. */
    test("a synchronous reject in a re-run goes to recover", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((err) => {
                seen.push(err.error.message);
                return true;
            });
            r.spawn((cx) => {
                if (cx.get(s) > 0) {
                    cx.suspend((res, rej) => rej(new Error("r" + c.peek(s))));
                }
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["r1"]);
    });

    /**
     * An effect clears the FLAG_STALE that queued its re-run only after
     * its fn returns. The callback guard read that flag as a newer
     * activation and dropped the resolve, so the re-run never finished.
     * Expected: the re-run's finalizer runs. Actual: it never does.
     */
    test("a callback that resolves synchronously in a re-run finishes that run", () => {
        const s = signal(0);
        const order = [];
        root((r) => {
            r.spawn((cx) => {
                let v = cx.get(s);
                cx.finalize(() => order.push("finalize " + v));
                cx.suspend((res) => res());
                order.push("body " + v);
            });
        });
        c.set(s, 1);
        expect(order).toEqual(["body 0", "finalize 0", "body 1", "finalize 1"]);
    });
});

describe("30: an async settle notifies, whatever c.equal() says", () => {
    /**
     * Bug 30 asked c.equal() to control the notification of an async
     * settle. A task that starts loading tells its readers, so that a
     * reader of c.loading() sees it, and its settle ends that, so it
     * tells them again even when the value is the same: the readers
     * run when it starts loading and when it settles, as a resource's do.
     */
    test("c.equal(true) after an await still ends the loading its readers saw", async () => {
        const id = signal(1);
        const t = c.task(async (cx, prev) => {
            cx.get(id);
            const data = await cx.suspend(Promise.resolve({ name: "same" }));
            cx.equal(prev !== void 0 && prev.name === data.name);
            return data;
        });
        await settle();
        const seen = [];
        c.effect((cx) => {
            seen.push(cx.loading(t));
        });
        c.set(id, 2);
        c.peek(t);
        await settle();
        expect(seen).toEqual([false, true, false]);
    });

    test("c.equal(false) after an await notifies subscribers of the same reference", async () => {
        const shared = { n: 0 };
        const s = signal(0);
        const t = c.task(async (cx) => {
            cx.get(s);
            await cx.suspend(Promise.resolve());
            shared.n++;
            cx.equal(false);
            return shared;
        });
        await settle();
        const seen = [];
        c.effect((cx) => {
            seen.push(cx.get(t).n);
        });
        c.set(s, 1);
        c.peek(t);
        await settle();
        expect(seen).toEqual([1, 1, 2]);
    });
});

describe("31: c.refuse() in an async task exposes the previous value as its error", () => {
    /**
     * refuse() sets FLAG_ERROR at once, but an async fn's return value
     * only reaches _settle a microtask later. Until then the task is
     * flagged errored while `_value` is still the previous result.
     * Expected: whatever a reader sees, an error is a Defect.
     * Actual: c.get(t) throws 10 and c.error(t) returns 10.
     */
    test("a reader in the same flush never sees the previous value as the error", async () => {
        const s = signal(5);
        const t = c.task(async (cx) => {
            const v = cx.get(s);
            if (v < 0) {
                return cx.refuse("negative");
            }
            return v * 2;
        });
        await settle();
        const thrown = [];
        const rejected = [];
        c.effect((cx) => {
            cx.get(s);
            try {
                cx.get(t);
            } catch (err) {
                thrown.push(err);
            }
            rejected.push(cx.error(t));
        });
        c.set(s, -1);
        for (const err of thrown) {
            expect(err instanceof Defect).toBe(true);
        }
        for (const err of rejected) {
            expect(err === null || err instanceof Defect).toBe(true);
        }
        if (t.is(Status.Error)) {
            expect(c.peek(t) instanceof Defect).toBe(true);
        }
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        expect(c.peek(t).type).toBe(Defect.Refuse);
    });
});

describeSrc("32: disposed senders are accepted by c.defer() and the bound factories", () => {
    /**
     * Signals are not disposable (D8), so a compute owned by another root
     * plays the disposed sender. Expected: throws ILLEGAL_READ like
     * c.get(). Actual: returns the stale value.
     */
    test("c.defer() of a disposed sender throws like c.get()", async () => {
        let s;
        const other = root((r) => {
            s = r.compute(() => 1);
        });
        other.dispose();
        let caught = null;
        c.task(async (cx) => {
            try {
                cx.defer(s);
            } catch (err) {
                caught = err;
            }
            await cx.suspend(Promise.resolve());
        });
        await settle();
        expect(caught instanceof Error).toBe(true);
    });

    /**
     * Expected: the disposed sender keeps no reference to the task.
     * Actual: settleDeps subscribes the task to it (`s._sub1 === t`).
     */
    test("a deferred sender disposed during the await is not linked to the task at settle", async () => {
        let s;
        const other = root((r) => {
            s = r.compute(() => 1);
        });
        const go = deferred();
        const t = c.task(async (cx) => {
            const v = cx.defer(s);
            await cx.suspend(go.promise);
            return v;
        });
        other.dispose();
        go.resolve();
        await settle();
        expect(subCount(s, t)).toBe(0);
    });

    /**
     * Expected: the fn never runs with `null` (a value the compute never
     * held), and the disposed compute keeps no link to the effect.
     * Actual: the effect runs with null and sits in `s._sub1`.
     */
    test("a bound effect over a disposed compute does not run with null", () => {
        let s;
        const other = root((r) => {
            s = r.compute(() => 1);
        });
        c.peek(s);
        other.dispose();
        const seen = [];
        let e = null;
        try {
            e = c.effect(s, (v) => {
                seen.push(v);
            });
        } catch (err) {
            /* throwing ILLEGAL_READ, like c.get(), is the expected outcome */
        }
        expect(seen).toEqual([]);
        expect(s._sub1).toBe(null);
    });
});

describeSrc("D4: a bound node whose dep was disposed", () => {
    /**
     * The bound check in _update skips the fn and fails the run, as a
     * c.get() of the disposed dep would.
     */
    test("a bound effect fails with ILLEGAL_READ when it re-runs, without calling its fn", () => {
        let dep;
        const other = root((r) => {
            dep = r.compute(() => 1);
        });
        const errors = [];
        let calls = 0;
        let e;
        root((r) => {
            r.recover((err) => {
                errors.push(err.error.message);
                return true;
            });
            e = r.effect(dep, () => {
                calls++;
            });
        });
        other.dispose();
        e.refresh();
        expect(calls).toBe(1);
        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/disposed/);
    });

    /** LAZY skips the first run, so deferEffect needs the check too. */
    test("a deferred bound effect over a disposed compute throws, and is not linked", () => {
        let s;
        const other = root((r) => {
            s = r.compute(() => 1);
        });
        c.peek(s);
        other.dispose();
        let thrown = null;
        try {
            c.effect(s, () => {}, Mode.Lazy);
        } catch (err) {
            thrown = err;
        }
        expect(thrown).toBeInstanceOf(Defect);
        expect(s._sub1).toBe(null);
    });

    test("a bound compute over a disposed compute starts errored, and is not linked", () => {
        let s;
        const other = root((r) => {
            s = r.compute(() => 1);
        });
        c.peek(s);
        other.dispose();
        let calls = 0;
        const b = c.compute(s, (v) => {
            calls++;
            return v;
        });
        expect(b.is(Status.Error)).toBe(true);
        expect(c.peek(b).error.message).toMatch(/disposed/);
        expect(calls).toBe(0);
        expect(s._sub1).toBe(null);
    });
});

describe("D2: an owner's children are disposed before its cleanups run", () => {
    test("on re-run, the previous run's child is disposed before the parent's cleanup runs", () => {
        const s = signal(0);
        const log = [];
        c.effect((cx) => {
            const v = cx.get(s);
            cx.cleanup(() => log.push("parent" + v));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child" + v));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["child0", "parent0"]);
    });

    test("an effect's child is disposed before the effect's cleanup runs", () => {
        const log = [];
        const e = c.effect((cx) => {
            cx.cleanup(() => log.push("parent"));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child"));
            });
        });
        e.dispose();
        expect(log).toEqual(["child", "parent"]);
    });

    test("a root's children are disposed before the root's cleanup runs", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => {
                cx.cleanup(() => log.push("child"));
            });
        });
        r.dispose();
        expect(log).toEqual(["child", "root"]);
    });

    /** The child's error is the parent's error, so the parent's cleanup
     *  must not be skipped by it. */
    test("a child whose cleanup throws on re-run still lets the parent's cleanup run", () => {
        const s = signal(0);
        const log = [];
        c.effect((cx) => {
            cx.recover(() => true);
            const v = cx.get(s);
            cx.cleanup(() => log.push("parent" + v));
            cx.effect((cx2) => {
                cx2.cleanup(() => {
                    if (v === 0) {
                        throw new Error("child cleanup");
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["parent0"]);
    });

    /**
     * A teardown error on re-run goes to the recover handler of the run
     * being torn down, which is dropped only after the cleanups: handled
     * there, the parent re-runs.
     */
    test("a child's cleanup error on re-run reaches the previous run's recover handler", () => {
        const s = signal(0);
        const caught = [];
        let runs = 0;
        const parent = c.effect((cx) => {
            runs++;
            const v = cx.get(s);
            cx.recover((err) => {
                caught.push(v + ":" + err.error.message);
                return true;
            });
            cx.effect((cx2) => {
                cx2.cleanup(() => {
                    if (v === 0) {
                        throw new Error("child cleanup");
                    }
                });
            });
        });
        c.set(s, 1);
        expect(caught).toEqual(["0:child cleanup"]);
        expect(parent.is(Status.Disposed)).toBe(false);
        expect(runs).toBe(2);
        c.set(s, 2);
        expect(runs).toBe(3);
    });
});

describe("33: an error escaping a flush's pre-run check deafens queued effects", () => {
    /**
     * flushEffects calls needsUpdate outside its try. A "Cycle detected"
     * thrown there escapes the flush, whose finally zeroes the queue
     * counts while the skipped effects keep FLAG_STALE / FLAG_PENDING,
     * so notify never queues them again. Cycles are unsupported, but
     * fix 06's contract is that an error never leaves the engine
     * inconsistent.
     * Expected: E2 runs for s2 and for `other`. Actual: E2 never runs again.
     */
    test("a cycle error from an effect's pre-run check does not deafen an unrelated effect", () => {
        const s = signal(0);
        const s2 = signal(0);
        const x = c.compute((cx) => cx.get(s));
        const y = c.compute((cx) => cx.get(s2));
        let b = null;
        let mode = 0;
        const a = c.compute((cx) => (mode === 0 ? cx.get(x) : cx.get(b) + cx.get(y)));
        b = c.compute((cx) => cx.get(a) + 1);
        c.peek(a);
        c.peek(b);
        mode = 1;
        c.set(s, 1);
        try {
            c.peek(a);
        } catch (err) {}
        try {
            c.peek(b);
        } catch (err) {}
        const log = [];
        c.effect((cx) => {
            try {
                cx.get(a);
            } catch (err) {}
            log.push("E1");
        });
        const other = signal(0);
        c.effect((cx) => {
            cx.get(s2);
            cx.get(other);
            log.push("E2");
        });
        log.length = 0;
        try {
            c.set(s2, 1);
        } catch (err) {
            /* the cycle may surface to the writer */
        }
        expect(log).toContain("E2");
        log.length = 0;
        c.set(other, 1);
        expect(log).toEqual(["E2"]);
    });

    /**
     * The COMPUTES phase (eager computes) also called needsUpdate
     * outside a try, and the flush's finally never resets COMPUTE_COUNT.
     * Expected: E2 runs for s2 and for `other`.
     */
    test("a cycle error from an eager compute's pre-run check does not deafen an unrelated effect", () => {
        const s = signal(0);
        const s2 = signal(0);
        const x = c.compute((cx) => cx.get(s));
        const y = c.compute((cx) => cx.get(s2));
        let b = null;
        let mode = 0;
        const a = c.compute((cx) => (mode === 0 ? cx.get(x) : cx.get(b) + cx.get(y)));
        b = c.compute((cx) => cx.get(a) + 1);
        c.peek(a);
        c.peek(b);
        mode = 1;
        c.set(s, 1);
        try {
            c.peek(a);
        } catch (err) {}
        try {
            c.peek(b);
        } catch (err) {}
        c.compute(
            (cx) => {
                try {
                    return cx.get(a);
                } catch (err) {
                    return -1;
                }
            },
            void 0,
            Mode.Eager
        );
        const log = [];
        const other = signal(0);
        c.effect((cx) => {
            cx.get(s2);
            cx.get(other);
            log.push("E2");
        });
        log.length = 0;
        try {
            c.set(s2, 1);
        } catch (err) {
            /* the cycle may surface to the writer */
        }
        expect(log).toContain("E2");
        log.length = 0;
        c.set(other, 1);
        expect(log).toEqual(["E2"]);
    });
});

describeSrc("34: node functions that run while the engine is idle", () => {
    /**
     * ComputeProto._settle replayed a change that arrived during a lock by
     * calling _update at idle. The write in the body then flushed at once,
     * in the middle of the run; the flush reset FENCE, the effect stamped
     * `s` over the task's stamp, and the task's patchDeps dropped `s`.
     * Tasks can't shield since D10, so this checks the same for a
     * shielded spawn, whose replay is queued and flushed.
     * Expected: the spawn still depends on `s`.
     */
    test("a shielded spawn replayed at release keeps its deps when its body writes a signal", async () => {
        const s = signal(1);
        const mode = signal(false);
        const extra = signal(0);
        const busy = signal(0);
        const resolvers = [];
        let runs = 0;
        const sp = c.spawn(async (cx) => {
            runs++;
            cx.get(s);
            cx.shield();
            cx.set(busy, runs);
            if (cx.get(mode)) {
                cx.get(extra);
            }
            await cx.suspend(new Promise((r) => resolvers.push(r)));
        });
        c.effect((cx) => {
            cx.get(busy);
            cx.get(s);
        });
        resolvers.shift()(1);
        await settle();
        c.set(s, 2);
        c.set(mode, true);
        resolvers.shift()(2);
        await settle();
        expect(runs).toBe(3);
        expect(depsOf(sp).includes(s)).toBe(true);
        resolvers.forEach((r) => r(3));
        await settle();
        const before = runs;
        c.set(s, 10);
        expect(runs).toBe(before + 1);
    });

    /** The same through the c.defer() replay, with a plain set() in the body. */
    test("a task re-run for a changed deferred dep keeps its deps when its body writes a signal", async () => {
        const s = signal(1);
        const token = signal("a");
        const mode = signal(false);
        const extra = signal(0);
        const busy = signal(0);
        const resolvers = [];
        let runs = 0;
        const t = c.task(async (cx) => {
            runs++;
            const v = cx.get(s);
            const tok = cx.defer(token);
            cx.set(busy, runs);
            if (cx.get(mode)) {
                cx.get(extra);
            }
            await cx.suspend(new Promise((r) => resolvers.push(r)));
            return v + tok;
        });
        c.effect((cx) => {
            cx.get(busy);
            cx.get(s);
        });
        resolvers.shift()(1);
        await settle();
        c.set(mode, true);
        c.peek(t);
        c.set(token, "b");
        resolvers.shift()(2);
        await settle();
        expect(runs).toBe(3);
        expect(depsOf(t).includes(s)).toBe(true);
    });

    /**
     * An idle c.set from a node pauses the node, writes, and then refreshes
     * the node's deps (unguard) while still idle. A compute pulled there
     * runs at idle, so a write in its fn flushes in the middle of its run.
     * Expected: the effect does not run inside K's fn. Actual: it does.
     */
    test("an idle c.set from a node does not run a dep compute while idle", async () => {
        const s = signal(1);
        const trig = signal(0);
        const busy = signal(0);
        let kRuns = 0;
        let eRuns = 0;
        let nested = 0;
        const k = c.compute((cx) => {
            kRuns++;
            const v = cx.get(s);
            cx.get(trig);
            const before = eRuns;
            cx.set(busy, kRuns);
            if (eRuns !== before) {
                nested++;
            }
            return v;
        });
        c.effect((cx) => {
            eRuns++;
            cx.get(busy);
            cx.get(s);
        });
        const t = c.task(async (cx) => {
            cx.get(k);
            await tick();
            cx.set(trig, 1);
        });
        c.peek(t);
        await settle();
        /** Changed 2026-11-23 (snapshot): the step's write lands before its
         *  settle, which checks k (unchanged), so the task settles current. */
        expect(kRuns).toBe(2);
        c.peek(t);
        expect(kRuns).toBe(2);
        expect(nested).toBe(0);
        expect(depsOf(k).includes(s)).toBe(true);
    });
});

describe("35: a throwing cleanup on re-run leaves the previous run's children alive", () => {
    /**
     * EffectProto._update runs clearCleanup and then clearOwned with no
     * try/finally between them, unlike _dispose. A cleanup that throws
     * skips clearOwned, so the children of the previous run stay alive
     * and keep reacting after the parent's resources were released.
     * Expected: the child of the first run is disposed and never runs
     * again. Actual: it is still alive and re-runs on other.set(1).
     */
    test("the previous run's child is disposed when the parent's cleanup throws", () => {
        const s = signal(0);
        const other = signal(0);
        const log = [];
        let child = null;
        c.effect((cx) => {
            cx.recover(() => true);
            const v = cx.get(s);
            cx.cleanup(() => {
                if (v === 0) {
                    throw new Error("cleanup");
                }
            });
            child = cx.effect((cx2) => {
                cx2.get(other);
                log.push("child" + v);
            });
        });
        const first = child;
        try {
            c.set(s, 1);
        } catch (err) {
            /* the cleanup error may surface; the child must still go */
        }
        expect(first.is(Status.Disposed)).toBe(true);
        log.length = 0;
        c.set(other, 1);
        expect(log.includes("child0")).toBe(false);
    });
});

describeSrc("36: c.suspend(task) in a stable task drops the task", () => {
    /**
     * The original bug: c.stable() called mid-run set FLAG_FREEZE, and
     * track(), which c.suspend(task) uses, ignored it, so patchDeps
     * dropped the task. STABLE is now a creation option and FLAG_FREEZE
     * is gone; this checks that a STABLE task still links the task it
     * suspends on in its first run, through track().
     */
    test("a STABLE task keeps the task it suspends on", async () => {
        const s = signal(1);
        const t = c.task((cx) => cx.get(s) * 10);
        let runs = 0;
        const outer = c.task(async (cx) => {
            runs++;
            return await cx.suspend(t);
        }, void 0, Mode.Stable);
        c.effect((cx) => {
            cx.get(outer);
        });
        await settle();
        expect(depsOf(outer).includes(t)).toBe(true);
        const before = runs;
        c.set(s, 2);
        c.peek(outer);
        await settle();
        expect(runs).toBe(before + 1);
        expect(c.peek(outer)).toBe(20);
    });
});

describe("37: a cleanup error that is already a Defect is wrapped again", () => {
    /**
     * Fix 07 stored a throwing cleanup's Defect on the compute unchanged.
     * A cleanup's PANIC still passes on unchanged: it fails the re-run,
     * and the next change runs the compute again.
     */
    test("a compute whose cleanup panics fails its re-run with that Defect", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            const v = cx.get(s);
            cx.cleanup(() => {
                if (v === 0) {
                    throw "bye";
                }
            });
            return v;
        });
        c.peek(comp);
        c.set(s, 1);
        const err = c.peek(comp);
        expect(comp.is(Status.Error)).toBe(true);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("bye");
        c.set(s, 2);
        expect(c.peek(comp)).toBe(2);
    });
});

describe("D1: an effect's controller is aborted on every re-run", () => {
    /**
     * README: the controller "is automatically aborted when the node
     * re-runs or is disposed". A sync effect's completed activation used
     * to release its controller without aborting it, so a listener
     * registered with { signal } leaked on every re-run.
     */
    test("a sync effect's controller is aborted when the effect re-runs", () => {
        const s = signal(0);
        const ctrls = [];
        c.effect((cx) => {
            cx.get(s);
            ctrls.push(cx.controller());
        });
        c.set(s, 1);
        expect(ctrls.length).toBe(2);
        expect(ctrls[0].signal.aborted).toBe(true);
        expect(ctrls[1].signal.aborted).toBe(false);
    });
});

describeSrc("D9: a callback suspend waits for the fn to return", () => {
    /**
     * The reject is held, so the rest of the body runs, and then the run
     * fails as a throw in the body would.
     */
    test("code after a synchronous reject still runs, then the run fails", () => {
        const order = [];
        let thrown = null;
        try {
            root((r) => {
                r.spawn((cx) => {
                    cx.suspend((res, rej) => rej(new Error("x")));
                    order.push("after");
                });
            });
        } catch (err) {
            thrown = err;
        }
        expect(order).toEqual(["after"]);
        expect(thrown).toBeInstanceOf(Defect);
        expect(thrown.error.message).toBe("x");
    });

    /**
     * A held task callback runs after the deps of the run are tracked,
     * so its reads link like reads after an await: the spawn re-runs on
     * them, and the links do not pile up.
     */
    test("reads in a held task callback re-run the node, without piling up links", () => {
        const s = signal(0);
        let runs = 0;
        let sp;
        root((r) => {
            const t = r.task((cx) => cx.suspend((res) => res(1)));
            sp = r.spawn((cx) => {
                runs++;
                cx.suspend(t, () => {
                    cx.get(s);
                });
            });
        });
        expect(runs).toBe(1);
        c.set(s, 1);
        c.set(s, 2);
        expect(runs).toBe(3);
        expect(subCount(s, sp)).toBe(1);
    });

    /**
     * A throw wins over a resolve held in the same run, and the held
     * resolve is dropped, so it can't settle a later run.
     */
    test("a throw after a synchronous resolve drops the held resolve", () => {
        const s = signal(0);
        const t = c.task((cx) => {
            if (cx.get(s) === 0) {
                cx.suspend((res) => res(1));
                throw new Error("x");
            }
            cx.suspend(() => {});
        });
        expect(t.is(Status.Error)).toBe(true);
        c.set(s, 1);
        c.peek(t);
        expect(t.is(Status.Loading)).toBe(true);
    });

    /**
     * The inner spawn holds its own resolve, then resolves the outer one
     * above it. Each run takes its own entry when its fn returns.
     */
    test("nested runs each settle with their own held delivery", () => {
        const order = [];
        c.spawn((cx) => {
            cx.finalize(() => order.push("outer finalize"));
            cx.suspend((res) => {
                cx.spawn((cy) => {
                    cy.finalize(() => order.push("inner finalize"));
                    cy.suspend((res2) => res2());
                    res();
                    order.push("inner body");
                });
            });
            order.push("outer body");
        });
        expect(order).toEqual(["inner body", "inner finalize", "outer body", "outer finalize"]);
    });
});

describe("D10: an await that closes a wait cycle is rejected", () => {
    /**
     * Two tasks that await each other after a startup gate. Expected:
     * the await that closes the cycle throws "Cycle detected", so both
     * tasks settle with an error. Before: both stayed loading for good.
     */
    test("two tasks awaiting each other both fail", async () => {
        const gate = deferred();
        let a, b;
        root((r) => {
            a = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend(b);
            });
            b = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend(a);
            });
        });
        gate.resolve();
        await settle();
        expect(a.is(Status.Loading)).toBe(false);
        expect(b.is(Status.Loading)).toBe(false);
        expect(a.is(Status.Error)).toBe(true);
        expect(b.is(Status.Error)).toBe(true);
        expect(c.peek(b).error.message).toBe("Cycle detected");
        expect(c.peek(a).error.message).toBe("Cycle detected");
    });

    test("a cycle through a third task is found", async () => {
        const gate = deferred();
        let a, b, d;
        root((r) => {
            a = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend(b);
            });
            b = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend(d);
            });
            d = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend(a);
            });
        });
        gate.resolve();
        await settle();
        expect([a.is(Status.Loading), b.is(Status.Loading), d.is(Status.Loading)]).toEqual([false, false, false]);
        expect([a.is(Status.Error), b.is(Status.Error), d.is(Status.Error)]).toEqual([true, true, true]);
    });

    test("an array await that closes a cycle fails", async () => {
        const gate = deferred();
        const other = deferred();
        let a, b, x;
        root((r) => {
            x = r.task(async (cx) => await cx.suspend(other.promise));
            a = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend(b);
            });
            b = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return await cx.suspend([x, a]);
            });
        });
        gate.resolve();
        await settle();
        other.resolve(1);
        await settle();
        expect(a.is(Status.Loading)).toBe(false);
        expect(b.is(Status.Loading)).toBe(false);
        expect(b.is(Status.Error)).toBe(true);
    });

    /** Control: waits that share a task without a cycle still settle. */
    test("a diamond of waits settles", async () => {
        const gate = deferred();
        let top, left, right;
        root((r) => {
            const base = r.task(async (cx) => {
                await cx.suspend(gate.promise);
                return 1;
            });
            left = r.task(async (cx) => (await cx.suspend(base)) + 1);
            right = r.task(async (cx) => (await cx.suspend(base)) + 2);
            top = r.task(async (cx) => {
                const [l, rr] = await cx.suspend([left, right]);
                return l + rr;
            });
        });
        gate.resolve();
        await settle();
        expect(c.peek(top)).toBe(5);
    });
});

describeSrc("D10: shield bookkeeping", () => {
    /** A spawn disposed on its own, once its shield releases, leaves its
     *  owner's children, so the owner's teardown can't dispose it again. */
    test("a shielded spawn disposed on its own leaves its owner's children", async () => {
        const d = deferred();
        let spawn;
        const r1 = root((r) => {
            r.effect(() => {});
            spawn = r.spawn(async (sc) => {
                sc.shield();
                await sc.suspend(d.promise);
            });
        });
        spawn.dispose();
        expect(r1._owned.includes(spawn)).toBe(true);
        d.resolve();
        await settle();
        expect(spawn.is(Status.Disposed)).toBe(true);
        expect(r1._owned.includes(spawn)).toBe(false);
        r1.dispose();
    });
});

describeSrc("39: a settle inside another node's run overwrites its dependency stamps", () => {
    /**
     * A callback suspend's resolve() runs later, here from inside
     * another node's fn. The task settles there: settleDeps stamps its
     * deps with a fresh SEED, and `s` is also a dep of `outer`, which is
     * still running. `outer` read nothing yet, so its read of `s` finds
     * a stamp that is not its own and subscribes `s` a second time.
     *
     * Expected: `outer` is subscribed to `s` once and runs once per write.
     * Actual: `outer` is subscribed twice.
     */
    test("a task resolved before the outer node reads a shared dep is not subscribed twice", () => {
        const s = signal(1);
        const u = signal(100);
        const k = signal(0);
        let resolveT = null;
        const t = c.task((cx) => {
            const v = cx.get(s) + cx.get(u);
            cx.suspend((resolve) => {
                resolveT = () => resolve(v * 10);
            });
        });
        let runs = 0;
        const outer = c.compute((cx) => {
            runs++;
            if (cx.get(k) > 0 && resolveT !== null) {
                const resolve = resolveT;
                resolveT = null;
                resolve();
            }
            return cx.get(s);
        });
        root((r) => {
            r.effect((cx) => {
                cx.get(outer);
            });
        });
        c.set(k, 1);
        expect(c.peek(t)).toBe(1010);
        expect(subCount(s, outer)).toBe(1);
        runs = 0;
        c.set(s, 2);
        expect(c.peek(outer)).toBe(2);
        expect(runs).toBe(1);
    });

    /**
     * `outer` reads `s`, then resolves the task, then reads a new dep,
     * so the run ends in patchDeps. The settle restamped `s`, and
     * patchDeps drops every dep whose stamp is not the run's own.
     *
     * Expected: `outer` keeps `s`, and s.set(2) gives 2 + 7.
     * Actual: `outer` loses `s` and stays at 8.
     */
    test("a compute keeps a dep it read before resolving a task", () => {
        const s = signal(1);
        const u = signal(100);
        const k = signal(0);
        const w = signal(7);
        let resolveT = null;
        c.task((cx) => {
            const v = cx.get(s) + cx.get(u);
            cx.suspend((resolve) => {
                resolveT = () => resolve(v * 10);
            });
        });
        const outer = c.compute((cx) => {
            const kv = cx.get(k);
            const sv = cx.get(s);
            if (kv > 0 && resolveT !== null) {
                const resolve = resolveT;
                resolveT = null;
                resolve();
            }
            return sv + (kv > 0 ? cx.get(w) : 0);
        });
        root((r) => {
            r.effect((cx) => {
                cx.get(outer);
            });
        });
        c.set(k, 1);
        expect(depsOf(outer)).toEqual([k, s, w]);
        c.set(s, 2);
        expect(c.peek(outer)).toBe(9);
    });

    /** Same in an effect, as when a transport's send() answers at once. */
    test("an effect keeps a dep it read before resolving a task", () => {
        const s = signal(1);
        const u = signal(100);
        const k = signal(0);
        const w = signal(7);
        let resolveT = null;
        c.task((cx) => {
            const v = cx.get(s) + cx.get(u);
            cx.suspend((resolve) => {
                resolveT = () => resolve(v * 10);
            });
        });
        const transport = {
            send() {
                if (resolveT !== null) {
                    const resolve = resolveT;
                    resolveT = null;
                    resolve();
                }
            }
        };
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                const kv = cx.get(k);
                const sv = cx.get(s);
                if (kv > 0) {
                    transport.send();
                }
                seen.push(sv + (kv > 0 ? cx.get(w) : 0));
            });
        });
        c.set(k, 1);
        c.set(s, 2);
        expect(seen).toEqual([1, 8, 9]);
    });

    /**
     * The task has a waiter, so its settle runs settleNotify, whose
     * first pass stamps the task's sync subscribers. `C` is one of them
     * and a dep of `outer`, which read it before resolving the task.
     *
     * Expected: `outer` keeps `C`.
     * Actual: patchDeps drops `C`.
     */
    test("a compute keeps a subscriber of the task it resolves", async () => {
        const k = signal(0);
        const w = signal(7);
        let resolveT = null;
        const t = c.task((cx) => {
            cx.suspend((resolve) => {
                resolveT = resolve;
            });
        });
        const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
        let outer;
        root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(t);
            });
            outer = r.compute((cx) => {
                const kv = cx.get(k);
                const cv = cx.get(C);
                if (kv > 0 && resolveT !== null) {
                    const resolve = resolveT;
                    resolveT = null;
                    resolve(5);
                }
                return cv + (kv > 0 ? cx.get(w) : 0);
            });
            r.effect((cx) => {
                cx.get(outer);
            });
        });
        c.set(k, 1);
        await settle();
        expect(depsOf(outer)).toEqual([k, C, w]);
    });

    /**
     * Guard, passes on master: a task that defers `s` and settles in its
     * own run, pulled from inside `outer`'s run. settleDefers stamps to
     * skip the deps the task already has, and must put back the stamp
     * `outer` left on `s`.
     */
    test("settleDefers inside another node's run keeps that node's deps", () => {
        const s = signal(1);
        const k = signal(0);
        const w = signal(7);
        const q = signal(0);
        const t = c.task((cx) => {
            const kv = cx.get(k);
            const sv = cx.defer(s);
            const qv = cx.defer(q);
            cx.suspend((resolve) => resolve(kv + sv + qv));
        });
        const outer = c.compute((cx) => {
            const kv = cx.get(k);
            const sv = cx.get(s);
            const tv = cx.loading(t) ? -1 : cx.get(t);
            return sv + tv + (kv > 0 ? cx.get(w) : 0);
        });
        root((r) => {
            r.effect((cx) => {
                cx.get(outer);
            });
        });
        c.set(k, 1);
        expect(depsOf(outer)).toEqual([k, s, t, w]);
        expect(depsOf(t)).toEqual([k, s, q]);
        expect(subCount(s, t)).toBe(1);
        c.set(s, 2);
        expect(c.peek(outer)).toBe(2 + (1 + 2 + 0) + 7);
    });
});

describe("40: a settle inside another node's run is lost on its readers", () => {
    /**
     * `outer` reads the task while it loads, then resolves it. The
     * settle notified `outer` while it ran, and the end of its run
     * cleared the mark, so `outer` kept the loading value.
     *
     * Expected: the settle is queued like a write. The task still loads
     * for the rest of the run, and `outer` re-runs with 50.
     * Actual: `outer` stays at -1.
     */
    test("a task resolved in another node's run settles after it, like a write", () => {
        const k = signal(0);
        let resolveT = null;
        const t = c.task((cx) => {
            cx.suspend((resolve) => {
                resolveT = resolve;
            });
        });
        const loading = [];
        const outer = c.compute((cx) => {
            const kv = cx.get(k);
            const v = cx.loading(t) ? -1 : cx.get(t);
            if (kv > 0 && resolveT !== null) {
                const resolve = resolveT;
                resolveT = null;
                resolve(50);
                loading.push(t.is(Status.Loading));
            }
            return v;
        });
        root((r) => {
            r.effect((cx) => {
                cx.get(outer);
            });
        });
        c.set(k, 1);
        expect(loading).toEqual([true]);
        expect(c.peek(t)).toBe(50);
        expect(c.peek(outer)).toBe(50);
    });

    /** Same for a reject. */
    test("a task rejected in another node's run errors after it", () => {
        const k = signal(0);
        let rejectT = null;
        const t = c.task((cx) => {
            cx.suspend((resolve, reject) => {
                rejectT = reject;
            });
        });
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                const kv = cx.get(k);
                seen.push(cx.loading(t) ? "loading" : t.is(Status.Error) ? "error" : "value");
                if (kv > 0 && rejectT !== null) {
                    const reject = rejectT;
                    rejectT = null;
                    reject(new Error("boom"));
                    seen.push(t.is(Status.Loading));
                }
            });
        });
        c.set(k, 1);
        expect(seen).toEqual(["loading", "loading", true, "error"]);
    });

    /**
     * `C` subscribes to the task and is a dep of `outer`. The settle
     * marked `C` stale and `C` notified the running `outer`, whose run
     * then cleared the mark. Nothing pulled `C`, so it stayed stale,
     * and every later notification skipped it.
     *
     * Expected: `outer` gets 5 + 7, and the next settle reaches it.
     * Actual: `outer` stays at -1 + 7 for good.
     */
    test("a subscriber of the task is not left stale", async () => {
        const k = signal(0);
        const w = signal(7);
        const base = signal(1);
        let resolveT = null;
        const t = c.task((cx) => {
            cx.get(base);
            cx.suspend((resolve) => {
                resolveT = resolve;
            });
        });
        const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
        let outer;
        root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(t);
            });
            outer = r.compute((cx) => {
                const kv = cx.get(k);
                const cv = cx.get(C);
                if (kv > 0 && resolveT !== null) {
                    const resolve = resolveT;
                    resolveT = null;
                    resolve(5);
                }
                return cv + (kv > 0 ? cx.get(w) : 0);
            });
            r.effect((cx) => {
                cx.get(outer);
            });
        });
        c.set(k, 1);
        await settle();
        expect(c.peek(outer)).toBe(12);
        c.set(k, 0);
        c.set(base, 2);
        resolveT(9);
        await settle();
        expect(c.peek(outer)).toBe(9);
    });

    /**
     * Guard, passes on master, which settled these right away: a queued
     * settle runs in the drain. It stamped the task's change time
     * TIME + 1, but the drain's pass is at TIME, so `C` re-ran at TIME
     * and still saw the task as newer. When the task reloaded, `C`
     * re-ran, read it as pending, and a settle to the same value did not
     * notify it again.
     *
     * Expected: `C` keeps 5 through the reload.
     * Actual, with the queue but without the fix: `C` is stuck at -1.
     */
    test("a settle in a drain does not leave its readers a tick behind", async () => {
        const base = signal(1);
        let resolveT = null;
        const t = c.task((cx) => {
            cx.get(base);
            cx.suspend((resolve) => {
                resolveT = resolve;
            });
        });
        const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
        root((r) => {
            r.effect((cx) => {
                cx.get(C);
            });
        });
        c.batch(() => resolveT(5));
        expect(c.peek(C)).toBe(5);
        c.set(base, 2);
        resolveT(5);
        await settle();
        expect(c.peek(C)).toBe(5);
    });

    /** Guard, same, with the resolve made in an effect's run. */
    test("a settle from an effect's run does not leave its readers a tick behind", async () => {
        const base = signal(1);
        const go = signal(0);
        let resolveT = null;
        const t = c.task((cx) => {
            cx.get(base);
            cx.suspend((resolve) => {
                resolveT = resolve;
            });
        });
        const C = c.compute((cx) => (cx.loading(t) ? -1 : cx.get(t)));
        root((r) => {
            r.effect((cx) => {
                cx.get(C);
            });
            r.effect((cx) => {
                if (cx.get(go) > 0 && resolveT !== null) {
                    const resolve = resolveT;
                    resolveT = null;
                    resolve(5);
                }
            });
        });
        c.set(go, 1);
        expect(c.peek(C)).toBe(5);
        c.set(base, 2);
        resolveT(5);
        await settle();
        expect(c.peek(C)).toBe(5);
    });
});

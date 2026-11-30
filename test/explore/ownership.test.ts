import { describe, describeSrc, test, expect } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect, flush } from "#anod-internal";
import type { Compute, DefectType, Effect, EffectReader, Root, RootContext } from "#anod";

const refuse = (error: unknown) => new Defect(error, Defect.Refuse);
const panic = (error: unknown) => new Defect(error, Defect.Panic);

/**
 * Exploratory tests: ownership, disposal, cleanup/finalize and error
 * handling/recovery. Tests marked BUG are expected to fail against the
 * current engine; the comment above each states expected vs actual and
 * the root cause.
 */

describeSrc("ownership", () => {
    test("owned child effects and computes are disposed when the parent re-runs", () => {
        const s = c.signal(0);
        const inner = c.signal(0);
        const log: unknown[] = [];
        let childEffect!: Effect;
        let childCompute!: Compute<number>;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                childCompute = cx.compute((cc) => cc.get(inner) + v);
                cx.cleanup(() => log.push("parent-cleanup:" + v));
                childEffect = cx.effect((c2) => {
                    log.push("child:" + v + ":" + c2.get(inner));
                    c2.cleanup(() => log.push("child-cleanup:" + v));
                });
            });
        });
        const oldEffect = childEffect;
        const oldCompute = childCompute;
        c.set(s, 1);
        expect(oldEffect.is(Status.Disposed)).toBe(true);
        expect(oldCompute!.is(Status.Disposed)).toBe(true);
        expect(childEffect.is(Status.Disposed)).toBe(false);
        log.length = 0;
        c.set(inner, 5);
        /** Only the new child reacts; the old one is gone for good. */
        expect(log).toEqual(["child-cleanup:1", "child:1:5"]);
        expect(c.peek(childCompute)).toBe(6);
    });

    test("owned siblings are disposed in reverse creation order", () => {
        const log: unknown[] = [];
        const r1 = c.root((r) => {
            for (let i = 0; i < 4; i++) {
                r.effect((cx) => {
                    cx.cleanup(() => log.push(i));
                });
            }
        });
        c.dispose(r1);
        expect(log).toEqual([3, 2, 1, 0]);
    });

    test("effects nested beyond the initial level table update and dispose", () => {
        const s = c.signal(0);
        const runs: number[] = [];
        let leaf!: Effect;
        const r1 = c.root((r) => {
            const nest = (owner: RootContext, depth: number) => {
                const e = owner.effect((cx) => {
                    if (depth === 6) {
                        runs.push(cx.get(s));
                        return;
                    }
                    nest(cx, depth + 1);
                });
                if (depth === 6) {
                    leaf = e;
                }
            };
            nest(r, 0);
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(runs).toEqual([0, 1, 2]);
        c.dispose(r1);
        expect(leaf.is(Status.Disposed)).toBe(true);
        c.set(s, 3);
        expect(runs).toEqual([0, 1, 2]);
    });

    test("a root created inside an effect is not owned by it", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        let inner!: Root;
        const outer = c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                if (inner === void 0) {
                    inner = cx.root((r2) => {
                        r2.effect((c2) => {
                            log.push(c2.get(s));
                        });
                    });
                }
            });
        });
        c.dispose(outer);
        expect(inner.is(Status.Disposed)).toBe(false);
        c.set(s, 1);
        expect(log).toEqual([0, 1]);
        c.dispose(inner);
    });

    /**
     * BUG (medium). Expected: a disposed child is dropped from its owner's
     * `_owned` list (or at least not accumulated forever). Actual: every
     * child created through a long-lived owner and later disposed stays in
     * `_owned` until the owner itself is disposed or re-runs, so a root that
     * creates and disposes effects on demand grows without bound.
     * Root cause: dispose()/_dispose never unlink from the owner; only
     * clearOwned (src/internal.js:3133) empties the array. addOwned
     * (src/internal.js:3118) only ever appends.
     */
    test("disposed children are not retained by a long-lived root", () => {
        /** Changed 2026-11-29: a root's context is for the code in its
         *  tree: the effects are made on demand by a listener its fn
         *  defines. */
        let make!: () => void;
        const r1 = c.root((r) => {
            make = () => {
                const e = r.effect(() => { });
                c.dispose(e);
            };
        });
        for (let i = 0; i < 100; i++) {
            // oxlint-disable-next-line anod/no-deferred-creation -- pins that on-demand children don't pile up in the root
            make();
        }
        expect(r1._owned === null || r1._owned.length < 100).toBe(true);
        c.dispose(r1);
    });
});

describe("disposal timing", () => {
    test("an effect that disposes itself mid-run finishes the run and never runs again", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("cleanup:" + v));
                if (v === 1) {
                    cx.dispose();
                    log.push("after-dispose:" + v);
                }
                log.push("run:" + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run:0", "cleanup:0", "after-dispose:1", "run:1", "cleanup:1"]);
        c.set(s, 2);
        expect(log.length).toBe(5);
    });

    test("an effect that disposes its root mid-flush stops every sibling", () => {
        const s = c.signal(0);
        const log = [];
        let r1!: Root;
        r1 = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.dispose(r1);
                }
            });
            r.effect((cx) => {
                log.push("b:" + cx.get(s));
            });
        });
        c.set(s, 1);
        expect(r1.is(Status.Disposed)).toBe(true);
        const settled = log.length;
        c.set(s, 2);
        c.set(s, 3);
        expect(log.length).toBe(settled);
    });

    test("a root disposed by its own effect during setup is torn down once its fn returns", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run, so the disposal
         *  lands when it returns: until then the root takes new children,
         *  which go with it. */
        let threw = false;
        let disposedAfterEffect;
        let child!: Effect;
        const r1 = c.root((r) => {
            r.effect((cx) => {
                cx.dispose(r);
            });
            disposedAfterEffect = r.is(Status.Disposed);
            try {
                child = r.effect(() => { });
            } catch (e) {
                threw = true;
            }
        });
        expect(disposedAfterEffect).toBe(false);
        expect(threw).toBe(false);
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(child.is(Status.Disposed)).toBe(true);
    });

    test("dispose inside a batch wins over a write in the same batch", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        c.batch(() => {
            c.set(s, 1);
            c.dispose(e);
        });
        expect(log).toEqual([0]);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("disposing twice runs cleanup once", () => {
        let calls = 0;
        let e;
        const r1 = c.root((r) => {
            e = r.effect((cx) => {
                cx.cleanup(() => calls++);
            });
        });
        c.dispose(e);
        c.dispose(e);
        c.dispose(r1);
        c.dispose(r1);
        expect(calls).toBe(1);
    });

    /**
     * BUG (medium). Expected: a write from a cleanup that runs during
     * root.dispose() does not re-run a sibling that is being torn down by
     * the same dispose. Actual: E1 re-runs with the new value during the
     * root's disposal, before clearOwned reaches it.
     * Root cause: idle dispose() calls _dispose() directly without leaving
     * IDLE (src/internal.js:432-433), so `s.set()` inside the cleanup flushes
     * immediately (src/internal.js:546) while clearOwned
     * (src/internal.js:3133) is half-way through the owned list.
     */
    test("a cleanup write during root disposal does not re-run a sibling being disposed", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        const r1 = c.root((r) => {
            r.effect((cx) => {
                log.push("e1:" + cx.get(s));
            });
            r.effect((cx) => {
                cx.cleanup(() => cx.set(s, 1));
            });
        });
        c.dispose(r1);
        expect(log).toEqual(["e1:0"]);
    });

    /**
     * BUG (medium). Expected: if the root callback throws, the effects it
     * already created are disposed (the caller never gets the root back, so
     * nothing else can dispose them). Actual: they stay alive and keep
     * reacting forever.
     * Root cause: startRoot (src/internal.js:4143-4151) uses try/finally only
     * for IDLE and never disposes the half-built root on a throw.
     */
    test("a root callback that throws does not leave its effects running", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        try {
            c.root((r) => {
                r.effect((cx) => {
                    log.push(cx.get(s));
                });
                throw new Error("setup failed");
            });
        } catch (e) { }
        c.set(s, 1);
        expect(log).toEqual([0]);
    });

});

describe("cleanup and finalize", () => {
    test("cleanup unwinds in reverse and finalize runs forward within one activation", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("c1:" + v));
                cx.cleanup(() => log.push("c2:" + v));
                cx.finalize(() => log.push("f1:" + v));
                cx.finalize(() => log.push("f2:" + v));
                log.push("run:" + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual([
            "run:0", "f1:0", "f2:0",
            "c2:0", "c1:0", "run:1", "f1:1", "f2:1"
        ]);
    });

    test("cleanup and finalize may write signals without looping", () => {
        const s = c.signal(0);
        const cleaned = c.signal(0);
        const finalized = c.signal(0);
        const seen: unknown[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => cx.set(cleaned, v + 100));
                cx.finalize(() => cx.set(finalized, v + 200));
            });
            r.effect((cx) => {
                seen.push([cx.get(cleaned), cx.get(finalized)]);
            });
        });
        c.set(s, 1);
        expect(c.peek(cleaned)).toBe(100);
        expect(c.peek(finalized)).toBe(201);
        expect(seen[seen.length - 1]).toEqual([100, 201]);
    });

    test("a cleanup on an owned compute runs when the owning effect re-runs", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                const comp = cx.compute((cc) => {
                    cc.cleanup(() => log.push("compute-cleanup:" + v));
                    return v;
                });
                c.peek(comp);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["compute-cleanup:0"]);
    });

    /**
     * BUG (high). Expected: a cleanup that throws when the effect re-runs is
     * reported to recover; if the effect recovers itself it stays alive and
     * keeps reacting, and the throwing cleanup is not kept for a second run.
     * Actual: the effect never runs again (it is a zombie: alive, not
     * disposed, but deaf to its deps).
     * Root cause: EffectProto._update calls clearCleanup before its
     * try/finally (src/internal.js:2524-2525), so the throw skips the
     * `this._flag &= ~(FLAG_SETUP | FLAG_STALE | FLAG_PENDING)` in that
     * finally (src/internal.js:2623). The effect keeps FLAG_STALE, and
     * notify() never re-enqueues a STALE node (src/internal.js:3379).
     */
    test("a cleanup that throws on re-run does not deafen a self-recovered effect", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.recover(() => true);
                const v = cx.get(s);
                log.push(v);
                if (v === 0) {
                    cx.cleanup(() => {
                        throw new Error("cleanup boom");
                    });
                }
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log[log.length - 1]).toBe(2);
    });

    /**
     * A cleanup that throws runs once. Its PANIC fails the re-run; with no
     * handler to take it, the effect is disposed and the write throws.
     */
    test("a cleanup that throws on re-run runs once and fails the effect", () => {
        const s = c.signal(0);
        let calls = 0;
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                if (cx.get(s) === 0) {
                    cx.cleanup(() => {
                        calls++;
                        throw new Error("cleanup boom");
                    });
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(calls).toBe(1);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    /**
     * BUG (medium-high). Expected: root.dispose() always tears down owned
     * effects, even if one of the root's own cleanups throws (finalize
     * already swallows; cleanup at least must not abort disposal). Actual:
     * the root reports `disposed === true` but its effect keeps running.
     * Root cause: RootProto._dispose runs clearCleanup before clearOwned
     * with no protection (src/internal.js:1810-1815); the throw skips
     * clearOwned. EffectProto._dispose has the same shape
     * (src/internal.js:2730-2735).
     */
    test("a throwing root cleanup does not keep owned effects alive", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        const r1 = c.root((r) => {
            r.cleanup(() => {
                throw new Error("root cleanup boom");
            });
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        try {
            c.dispose(r1);
        } catch (e) { }
        expect(r1.is(Status.Disposed)).toBe(true);
        c.set(s, 1);
        expect(log).toEqual([0]);
    });
});

describe("error propagation", () => {
    /**
     * BUG (high). Expected: an effect created on the global `c` that throws
     * surfaces the documented `{ error, type: FATAL }` object. Actual:
     * TypeError "undefined is not an object (evaluating 'recover.length')".
     * Root cause: global-c effects get the Clock instance as `_owner`
     * (`new Effect(..., this, ...)`, src/internal.js:2874). tryRecover walks
     * into it (src/internal.js:3187-3192), but Clock.prototype defines no
     * `_recover` (src/internal.js:240-244). _checkRecover sees `undefined !==
     * null` and calls `.length` on undefined (src/internal.js:3149-3156).
     */
    test("an unowned effect that throws on creation surfaces a PANIC error", () => {
        let caught = null;
        try {
            c.effect(() => {
                throw new Error("boom");
            });
        } catch (e) {
            caught = e;
        }
        expect(caught instanceof TypeError).toBe(false);
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("boom");
    });

    /**
     * BUG (high). Same root cause as above, on the re-run path. Expected: a
     * global-c effect that throws on re-run is disposed and the error is a
     * FATAL object. Actual: a TypeError escapes and the effect is never
     * disposed (tryRecover throws before `node._dispose()` at
     * src/internal.js:4250-4252).
     */
    test("an unowned effect that throws on re-run is disposed", () => {
        const s = c.signal(0);
        const e = c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw new Error("boom");
            }
        });
        let caught = null;
        try {
            c.set(s, 1);
        } catch (err) {
            caught = err;
        }
        expect(caught instanceof TypeError).toBe(false);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    /**
     * BUG (high). Expected: an unhandled throw from a child effect created
     * during its parent's run reaches the caller as `{ error: Error, type:
     * FATAL }`, and each recover handler on the owner chain is asked once.
     * Actual: the outer and root handlers are each called twice, and the
     * second call (plus the final throw) gets a double-wrapped
     * `{ error: { error, type }, type: FATAL }`.
     * Root cause: startEffect's non-idle branch rethrows the already-wrapped
     * error after tryRecover returned RECOVER_NONE (src/internal.js:4216-4218).
     * The parent's catch then wraps it again (src/internal.js:4191) and runs
     * tryRecover a second time over the same owners.
     */
    test("an unhandled child-effect throw is wrapped once and each handler sees it once", () => {
        const calls: ((string | boolean | DefectType)[])[] = [];
        let caught = null;
        try {
            c.root((r) => {
                r.recover((e) => {
                    calls.push(["root", e.type, e.error instanceof Error]);
                    throw e;
                });
                r.effect((cx) => {
                    cx.recover((e) => {
                        calls.push(["outer", e.type, e.error instanceof Error]);
                        throw e;
                    });
                    cx.effect(() => {
                        throw new Error("inner");
                    });
                });
            });
        } catch (e) {
            caught = e;
        }
        expect(calls).toEqual([["outer", Defect.Panic, true], ["root", Defect.Panic, true]]);
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("inner");
    });

    /**
     * BUG (high). Same unhandled child-effect throw, PANIC flavour. Expected:
     * the PANIC type survives to the caller. Actual: it reaches the caller
     * as FATAL wrapping the PANIC object.
     * Root cause: as above (src/internal.js:4191 wraps every non-own-panic
     * throw).
     */
    test("an unhandled child-effect panic keeps its PANIC type", () => {
        let caught = null;
        try {
            c.root((r) => {
                r.effect((cx) => {
                    cx.effect((c2) => {
                        throw "nope";
                    });
                });
            });
        } catch (e) {
            caught = e;
        }
        expect(caught).toEqual(panic("nope"));
    });

    /**
     * BUG (high). Expected: an unbound compute that reads an errored dep via
     * c.get() ends up with the same error value as a bound compute on that
     * dep. The bound path passes the dep's `{ error, type }` through
     * unchanged. Actual: the unbound compute stores
     * `{ error: { error: "neg", type: REFUSE }, type: FATAL }`, and each extra
     * unbound hop adds another layer.
     * Root cause: val() rethrows the dep's error object
     * (src/internal.js:476-477). ComputeProto._update's catch wraps any
     * throw that is not its own panic as FATAL (src/internal.js:2369-2374),
     * while the bound path copies dep._value (src/internal.js:2309-2312).
     */
    test("an unbound compute propagates a dep's error like a bound compute does", () => {
        const s = c.signal(-1);
        const a = c.compute((cx) => {
            const v = cx.get(s);
            return v < 0 ? cx.refuse("neg") : v;
        });
        const bound = c.compute(a, (v) => v * 2);
        const unbound = c.compute((cx) => cx.get(a) * 2);
        expect(c.peek(bound)).toEqual(refuse("neg"));
        expect(c.peek(unbound)).toEqual(refuse("neg"));
    });

    /**
     * BUG (medium-high). Expected: when an effect reads a compute that
     * refused, the recover handler sees the REFUSE error (README: "This lets
     * you cleanly separate expected errors from unexpected crashes").
     * Actual: the handler gets
     * `{ error: { error: "neg", type: REFUSE }, type: FATAL }`, so a handler
     * that filters on FATAL treats the validation failure as a crash.
     * Root cause: val() / the bound effect path rethrows the dep's error
     * object (src/internal.js:477, 2548). flushEffects/startEffect wrap it
     * as FATAL because the effect itself never panicked
     * (src/internal.js:4191, 4248).
     */
    /** An effect has no value to refuse: the REFUSE reaches recover as a
     *  PANIC with the same error. */
    test("an effect reading a refused compute hands recover a PANIC with the REFUSE's error", () => {
        const s = c.signal(-1);
        let unbound = null;
        let bound = null;
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                return v < 0 ? cx.refuse("neg") : v;
            });
            r.effect((cx) => {
                cx.recover((e) => {
                    unbound = e;
                    return true;
                });
                cx.get(a);
            });
            r.effect((cx) => {
                cx.recover((e) => {
                    bound = e;
                    return true;
                });
                cx.effect(a, () => { });
            });
        });
        expect(unbound).toEqual(panic("neg"));
        expect(bound).toEqual(panic("neg"));
    });

    /**
     * BUG (medium-high). Async counterpart. Expected: a spawn that awaits a
     * failed task without catching hands recover the task's
     * `{ error: Error, type: FATAL }`, the same object a try/catch around
     * the await receives (see test/async.test.js "caught.error.message").
     * Actual: recover gets `{ error: { error: Error, type: FATAL }, type: FATAL }`.
     * Root cause: the rejected suspend() promise carries the task's error
     * object. resolvePromise routes it to node._error (src/internal.js:3698),
     * and EffectProto._error wraps it as FATAL again (src/internal.js:2710-2712).
     * PORTED to callbacks (2026-11-28).
     */
    test("a spawn suspended on a failed task with no onReject hands recover the task's error unwrapped", async () => {
        let seen = null;
        const r1 = c.root((r) => {
            const t = r.task((cx) => {
                cx.suspend(Promise.resolve(), () => {
                    throw new Error("task fail");
                });
            });
            r.spawn((cx) => {
                cx.recover((e) => {
                    seen = e;
                    return true;
                });
                cx.suspend(t, () => { });
            });
        });
        for (let i = 0; i < 5; i++) {
            await Promise.resolve();
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        expect(seen!.type).toBe(Defect.Panic);
        expect(seen!.error instanceof Error).toBe(true);
        expect(seen!.error.message).toBe("task fail");
        c.dispose(r1);
    });

    test("a disposed compute is not re-run by get() and c.get() reports ILLEGAL_READ as PANIC", () => {
        let calls = 0;
        let got = "unset";
        let seen = null;
        /** Changed 2026-11-23 (snapshot): a root fn is a run, so a disposal
         *  in it lands when it returns: the compute is disposed from outside. */
        let comp!: Compute<number>;
        const r1 = c.root((r) => {
            comp = r.compute(() => {
                calls++;
                return 1;
            });
            c.peek(comp);
        });
        c.dispose(comp);
        /** A disposed compute has no value: get() throws (D4). */
        try {
            c.peek(comp);
        } catch (err) {
            got = err.message;
        }
        const e = c.effect((cx) => {
            cx.recover((e: unknown) => {
                seen = e;
                return true;
            });
            cx.get(comp);
        });
        expect(calls).toBe(1);
        expect(got).toBe("Cannot read a disposed node or yourself");
        expect(seen!.type).toBe(Defect.Panic);
        expect(seen!.error.message).toBe("Cannot read a disposed node or yourself");
        c.dispose(e);
        c.dispose(r1);
    });

    /**
     * BUG (high). Expected: a panic caught inside one activation does not
     * change how a later activation's unexpected throw is classified. Actual:
     * the next run's `throw new Error("real")` reaches recover as a raw Error
     * (no `{ error, type }` wrapper, `type` undefined).
     * Root cause: panic() sets FLAG_PANIC on the effect
     * (src/internal.js:1086). Only the error path clears it
     * (src/internal.js:4249). EffectProto._update never resets it at the
     * start of a run (src/internal.js:2516-2536), unlike
     * ComputeProto._update (src/internal.js:2278-2288).
     */
    test("a panic caught in one run does not leak FLAG_PANIC into the next run", () => {
        const s = c.signal(0);
        const seen: Defect<Error>[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.recover((e) => {
                    seen.push(e as Defect<Error>);
                    return true;
                });
                const v = cx.get(s);
                if (v === 0) {
                    try {
                        throw "handled locally";
                    } catch (_) { }
                }
                if (v === 1) {
                    throw new Error("real");
                }
            });
        });
        c.set(s, 1);
        expect(seen.length).toBe(1);
        expect(seen[0] instanceof Error).toBe(false);
        expect(seen[0].type).toBe(Defect.Panic);
        expect(seen[0].error.message).toBe("real");
    });

    /**
     * BUG (high). Expected: effect C's creation only triggers a downstream
     * effect, which throws with no handler. That error is not C's: C stays
     * alive and C's root handler is not asked about it (or at least not
     * with a double-wrapped error). Actual: startEffect attributes the
     * downstream error to C, wraps it again, hands it to C's root recover
     * and disposes C.
     * Root cause: in startEffect's idle branch the trailing `flush()` sits
     * inside the same try as `node._update(TIME)` (src/internal.js:4181-4186),
     * so the catch (src/internal.js:4187-4199) treats every error from that
     * flush as the new node's own.
     */
    test("an effect is not disposed for an error thrown by an effect it triggered", () => {
        const trigger = c.signal(0);
        const s = c.signal(0);
        const runs: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(trigger) === 1) {
                    throw new Error("downstream");
                }
            });
        });
        let creator!: EffectReader;
        try {
            /** Made at idle, as in the bug: the downstream error escapes
             *  this call, so capture the node from its context. */
            c.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- c.effect() throws, so its context is the only handle
                creator = cx;
                runs.push(cx.get(s));
                cx.set(trigger, 1);
            });
        } catch (e) { }
        expect(creator.is(Status.Disposed)).toBe(false);
        c.set(s, 1);
        expect(runs).toEqual([0, 1]);
    });

    test("an effect that throws on creation under a recovering root does not stop root setup", () => {
        const log: string[] = [];
        let failed!: Effect;
        const r1 = c.root((r) => {
            r.recover((e) => {
                log.push("recovered:" + (e.error as Error).message);
                return true;
            });
            failed = r.effect(() => {
                throw new Error("init");
            });
            r.effect(() => {
                log.push("second");
            });
        });
        expect(log).toEqual(["recovered:init", "second"]);
        expect(failed.is(Status.Disposed)).toBe(true);
        c.dispose(r1);
    });

    test("deep owner recovery disposes only the failing node", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let mid!: Effect;
        let leaf!: Effect;
        c.root((r) => {
            r.recover((e) => {
                log.push("root:" + (e.error as Error).message);
                return true;
            });
            r.effect((cx) => {
                mid = cx.effect((c2) => {
                    leaf = c2.effect((c3) => {
                        if (c3.get(s) === 1) {
                            throw new Error("leaf");
                        }
                        log.push("leaf:" + c3.get(s));
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["leaf:0", "root:leaf"]);
        expect(leaf.is(Status.Disposed)).toBe(true);
        expect(mid.is(Status.Disposed)).toBe(false);
    });

    test("an effect that recovers itself re-runs once the errored compute heals", () => {
        const s = c.signal(-1);
        const log: string[] = [];
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                if (v < 0) {
                    throw new Error("bad:" + v);
                }
                return v;
            });
            r.effect((cx) => {
                cx.recover((e) => {
                    log.push("recover");
                    return true;
                });
                log.push("val:" + cx.get(a));
            });
        });
        expect(log).toEqual(["recover"]);
        c.set(s, 4);
        expect(log).toEqual(["recover", "val:4"]);
        c.set(s, -2);
        c.set(s, 5);
        expect(log).toEqual(["recover", "val:4", "recover", "val:5"]);
    });

    test("c.error() tracks error state reactively without throwing", () => {
        const s = c.signal(1);
        const states: string[] = [];
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                return v > 10 ? cx.refuse("too large") : v;
            });
            r.effect((cx) => {
                const err = cx.error(a);
                states.push(err === null ? "ok:" + c.peek(a) : "err:" + err.error + ":" + err.type);
            });
        });
        c.set(s, 20);
        c.set(s, 2);
        expect(states).toEqual(["ok:1", "err:too large:" + Defect.Refuse, "ok:2"]);
    });

    test("stable and plain computes recover once their dep stops throwing", () => {
        const s = c.signal(-1);
        const make = (opts: number) => c.compute((cx) => {
            const v = cx.get(s);
            if (v < 0) {
                throw new Error("neg");
            }
            return v * 10;
        }, void 0, opts);
        const stable = make(Mode.Stable);
        const plain = make(0);
        expect(stable.is(Status.Error)).toBe(true);
        expect(plain.is(Status.Error)).toBe(true);
        c.set(s, 2);
        expect(c.peek(stable)).toBe(20);
        expect(stable.is(Status.Error)).toBe(false);
        expect(c.peek(plain)).toBe(20);
        const seen: number[] = [];
        const e = c.effect(plain, (v) => seen.push(v));
        c.dispose(e);
        /** Unobserved again, it re-derives the error on read, then heals. */
        c.set(s, -1);
        expect((c.peek(plain)! as Defect<Error>).error.message).toBe("neg");
        c.set(s, 3);
        expect(c.peek(plain)).toBe(30);
        expect(seen).toEqual([20]);
    });

    test("c.equal(true) before a throw does not suppress the error downstream", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                cx.equal(true);
                if (v === 1) {
                    throw new Error("x");
                }
                return 0;
            });
            r.effect((cx) => {
                seen.push(cx.error(a) === null ? "ok" : "err");
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["ok", "err"]);
    });
});

describe("engine state after errors", () => {
    test("a throw in one flat effect does not stop siblings in the same queue", () => {
        const s = c.signal(0);
        const log: number[] = [];
        let bad!: Effect;
        c.root((r) => {
            bad = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("bad");
                }
            });
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        let caught = null;
        try {
            c.set(s, 1);
        } catch (e) {
            caught = e;
        }
        expect(caught.error.message).toBe("bad");
        expect(bad.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });

    /**
     * BUG (high). Expected: `victim.dispose()` called by an effect during a
     * flush takes effect even if another effect in that flush throws.
     * Actual: the dispose is silently dropped, and the victim stays alive
     * and keeps running.
     * Root cause: as above: DISPOSER_COUNT is zeroed in flush()'s `finally`
     * (src/internal.js:4360-4361) without draining DISPOSES.
     */
    test("a dispose queued by an effect survives another effect throwing in the same flush", () => {
        const s = c.signal(0);
        const other = c.signal(0);
        let runs = 0;
        let victim!: Effect;
        c.root((r) => {
            victim = r.effect((cx) => {
                cx.get(other);
                runs++;
            });
            r.effect((cx) => {
                const v = cx.get(s);
                cx.effect(() => { });
                if (v === 1) {
                    cx.dispose(victim);
                }
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
        });
        try {
            c.set(s, 1);
        } catch (e) { }
        c.set(other, 1);
        expect(victim.is(Status.Disposed)).toBe(true);
        expect(runs).toBe(1);
    });

    /**
     * BUG (high). Expected: if a recover handler itself throws, the failing
     * effect is still disposed, and its siblings in the same flush still
     * run and keep reacting. Actual: the failing effect stays alive (and
     * runs again on the next change), and the sibling behind it in the
     * queue is deaf from then on.
     * Root cause: tryRecover is called unguarded inside flushEffects' catch
     * (src/internal.js:4250). A throwing handler escapes before
     * `node._dispose()` (src/internal.js:4251-4253) and aborts the rest of
     * the queue, whose nodes keep FLAG_STALE (see notify,
     * src/internal.js:3379).
     */
    test("a throwing recover handler still disposes the effect and keeps siblings alive", () => {
        const s = c.signal(0);
        const log: number[] = [];
        let bad!: Effect;
        c.root((r) => {
            r.recover(() => {
                throw new Error("handler boom");
            });
            bad = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        try {
            c.set(s, 1);
        } catch (e) { }
        expect(bad.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });

});

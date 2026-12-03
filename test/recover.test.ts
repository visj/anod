import { describe, test, expect, thrown } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Effect, Root, RootContext } from "#anod";


describe("recover", () => {
    describe("root recovery", () => {
        test("swallows error when recover returns true", () => {
            let recovered = null;

            const r1 = c.root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    throw new Error("boom");
                });
            });

            expect(recovered!.type).toBe(2);
            expect(recovered!.error).toBeInstanceOf(Error);
            expect(recovered!.error.message).toBe("boom");
            c.dispose(r1);
        });

        test("propagates error when recover throws it", () => {
            let recovered = null;

            try {
                c.root(r => {
                    r.recover(err => {
                        recovered = err;
                        throw err;
                    });

                    r.effect(c => {
                        throw new Error("boom");
                    });
                });
                expect(true).toBe(false);
            } catch (e) {
                expect(e.error.message).toBe("boom");
            }

            expect(recovered!.type).toBe(2);
            expect(recovered!.error).toBeInstanceOf(Error);
        });

        test("propagates error when no recover is registered", () => {
            try {
                c.root(r => {
                    r.effect(c => {
                        throw new Error("unhandled");
                    });
                });
                expect(true).toBe(false);
            } catch (e) {
                expect(e.type).toBe(2);
                expect(e.error.message).toBe("unhandled");
            }
        });
    });

    describe("multiple handlers", () => {
        test("stops bubbling when first handler returns true", () => {
            let calls: string[] = [];

            const r1 = c.root(r => {
                r.recover(err => {
                    calls.push("first");
                    return true;
                });
                r.recover(err => {
                    calls.push("second");
                    return true;
                });

                r.effect(c => {
                    throw new Error("boom");
                });
            });

            expect(calls).toEqual(["first"]);
            c.dispose(r1);
        });

        test("tries second handler when first throws", () => {
            let calls: string[] = [];

            const r1 = c.root(r => {
                r.recover(err => {
                    calls.push("first");
                    throw err;
                });
                r.recover(err => {
                    calls.push("second");
                    return true;
                });

                r.effect(c => {
                    throw new Error("boom");
                });
            });

            expect(calls).toEqual(["first", "second"]);
            c.dispose(r1);
        });
    });

    describe("compute error to effect", () => {
        test("recovers when effect throws on errored compute value", () => {
            let recovered = null;
            const s1 = c.signal(0);

            const r1 = c.root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    if (c.get(s1) > 0) {
                        throw new Error("compute error");
                    }
                });
            });

            expect(recovered).toBeNull();
            c.set(s1, 1);
            expect(recovered!.type).toBe(2);
            expect(recovered!.error).toBeInstanceOf(Error);
            expect(recovered!.error.message).toBe("compute error");
            c.dispose(r1);
        });
    });

    describe("nested scope recovery", () => {
        test("inner scope handles error without reaching outer", () => {
            let innerCalled = false;
            let outerCalled = false;

            const r1 = c.root(r => {
                r.recover(() => {
                    outerCalled = true;
                    return true;
                });

                r.effect(c => {
                    c.recover(() => {
                        innerCalled = true;
                        return true;
                    });

                    c.effect(c2 => {
                        throw new Error("inner error");
                    });
                });
            });

            expect(innerCalled).toBe(true);
            expect(outerCalled).toBe(false);
            c.dispose(r1);
        });

        test("bubbles to outer when inner throws", () => {
            let innerCalled = false;
            let outerCalled = false;

            const r1 = c.root(r => {
                r.recover(() => {
                    outerCalled = true;
                    return true;
                });

                r.effect(c => {
                    c.recover((err) => {
                        innerCalled = true;
                        throw err;
                    });

                    c.effect(c2 => {
                        throw new Error("bubble up");
                    });
                });
            });

            expect(innerCalled).toBe(true);
            expect(outerCalled).toBe(true);
            c.dispose(r1);
        });
    });

    describe("effect disposal", () => {
        test("errored effect is disposed even when recovered", () => {
            const s1 = c.signal(0);
            let runs = 0;

            const r1 = c.root(r => {
                r.recover(() => true);

                r.effect(c => {
                    runs++;
                    if (c.get(s1) > 0) {
                        throw new Error("boom");
                    }
                });
            });

            expect(runs).toBe(1);
            c.set(s1, 1);
            expect(runs).toBe(2); // "Effect ran once more before dying"

            c.set(s1, 2);
            expect(runs).toBe(2); // "Effect should not run after disposal"
            c.dispose(r1);
        });
    });

    describe("batch recovery", () => {
        test("recovers error during batch and completes normally", () => {
            const s1 = c.signal(false);
            const s2 = c.signal(1);
            let recovered = null;
            let s2val = 0;

            const r1 = c.root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    if (c.get(s1)) {
                        throw new Error("batch error");
                    }
                });

                r.effect(c => {
                    s2val = c.get(s2);
                });
            });

            c.batch(() => {
                c.set(s1, true);
                c.set(s2, 42);
            });

            expect(recovered!.type).toBe(2);
            expect(recovered!.error).toBeInstanceOf(Error);
            expect(recovered!.error.message).toBe("batch error");
            expect(s2val).toBe(42); // "Other effects in the batch should still run"
            c.dispose(r1);
        });
    });

    describe("recovery on triggered update", () => {
        test("recovers error triggered by signal change", () => {
            const s1 = c.signal(false);
            let recovered = null;

            const r1 = c.root(r => {
                r.recover(err => {
                    recovered = err;
                    return true;
                });

                r.effect(c => {
                    if (c.get(s1)) {
                        throw new Error("triggered");
                    }
                });
            });

            expect(recovered).toBeNull();
            c.set(s1, true);
            expect(recovered!.type).toBe(2);
            expect(recovered!.error).toBeInstanceOf(Error);
            expect(recovered!.error.message).toBe("triggered");
            c.dispose(r1);
        });
    });

    describe("recover re-registration", () => {
        test("old recover handler is cleared on effect re-run", () => {
            const s1 = c.signal(0);
            let handlerVersion = 0;
            let recoveredVersion = -1;

            const r1 = c.root(r => {
                r.effect(c => {
                    let version = c.get(s1);
                    handlerVersion = version;

                    c.recover(err => {
                        recoveredVersion = version;
                        return true;
                    });

                    if (version > 1) {
                        c.effect(c2 => {
                            throw new Error("fail");
                        });
                    }
                });
            });

            c.set(s1, 1);
            expect(handlerVersion).toBe(1);

            c.set(s1, 2);
            expect(recoveredVersion).toBe(2); // "Should use the fresh handler, not the stale one"
            c.dispose(r1);
        });
    });

    describe("dispose clears recover", () => {
        test("dispose nullifies recover handlers", () => {
            const s1 = c.signal(0);
            let recovered = false;

            const r1 = c.root(r => {
                r.recover(() => {
                    recovered = true;
                    return true;
                });
            });

            c.dispose(r1);
            // After dispose, the root's recover should be cleaned up
            // We verify by checking that creating effects outside the disposed root
            // that throw will not be caught
            try {
                c.root(r => {
                    r.effect(c => {
                        throw new Error("after dispose");
                    });
                });
                expect(true).toBe(false);
            } catch (e) {
                expect(e.type).toBe(2);
                expect(e.error.message).toBe("after dispose");
            }

            expect(recovered).toBe(false);
        });
    });

    describe("recover handlers in one list with the cleanups and deferred fns", () => {
        test("a cleanup that throws at the re-run goes to its run's handler, registered after it", () => {
            const s = c.signal(0);
            const log: string[] = [];
            c.root(r => {
                r.effect(c => {
                    const v = c.get(s);
                    c.cleanup(() => {
                        if (v === 0) {
                            throw "c0";
                        }
                        log.push("clean" + v);
                    });
                    c.recover(err => { log.push("rec" + v + ":" + err.error); });
                    log.push("run" + v);
                });
            });
            c.set(s, 1);
            c.set(s, 2);
            expect(log).toEqual(["run0", "rec0:c0", "run1", "clean1", "run2"]);
        });

        test("deferred fns run at the run's end; its cleanups and handler stay for the re-run", () => {
            const s = c.signal(0);
            const log: string[] = [];
            c.root(r => {
                r.effect(c => {
                    const v = c.get(s);
                    c.recover(err => { log.push("rec" + v + ":" + err.error); });
                    c.cleanup(() => {
                        log.push("clean" + v);
                        if (v === 1) {
                            throw "boom";
                        }
                    });
                    c.defer(() => { log.push("fin" + v); });
                    log.push("run" + v);
                });
            });
            c.set(s, 1);
            c.set(s, 2);
            expect(log).toEqual([
                "run0", "fin0",
                "clean0", "run1", "fin1",
                "clean1", "rec1:boom", "run2", "fin2"
            ]);
        });

        test("a single recover handler is not run as a cleanup", () => {
            const s = c.signal(0);
            let calls = 0;
            c.root(r => {
                r.effect(c => {
                    c.get(s);
                    c.recover(() => { calls++; });
                });
            });
            c.set(s, 1);
            c.set(s, 2);
            expect(calls).toBe(0);
        });

        test("a root's handler takes what its cleanup throws at disposal", () => {
            const log: string[] = [];
            const r1 = c.root(r => {
                r.cleanup(() => { throw "c"; });
                r.recover(err => { log.push("rec:" + err.error); });
            });
            c.dispose(r1);
            expect(log).toEqual(["rec:c"]);
        });

        test("a creation error its owner declined is not asked about again, with a cleanup before the handler", () => {
            const log: string[] = [];
            let thrown = null;
            try {
                c.root(r => {
                    r.effect(c => {
                        c.cleanup(() => { log.push("clean"); });
                        c.recover(err => {
                            log.push("rec:" + (err.error as Error).message);
                            throw err;
                        });
                        c.effect(() => { throw new Error("boom"); });
                    });
                });
            } catch (err) {
                thrown = err;
            }
            expect(log).toEqual(["rec:boom", "clean"]);
            expect(thrown.error.message).toBe("boom");
        });
    });
});

describe("the handler walk", () => {
    test("a node's own handlers in order, then each owner up the chain; the failing node goes, the owners live", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        let mid!: Effect, leaf!: Effect;
        const r1 = c.root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            mid = r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("mid:" + err.error);
                    throw err;
                });
                leaf = cx.effect((cx2) => {
                    cx2.recover((err) => {
                        seen.push("leaf1:" + err.error);
                        throw err;
                    });
                    cx2.recover((err) => {
                        seen.push("leaf2:" + err.error);
                        throw err;
                    });
                    if (cx2.get(s) === 1) {
                        throw "x";
                    }
                });
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["leaf1:x", "leaf2:x", "mid:x", "root:x"]);
        expect(leaf.is(Status.Disposed)).toBe(true);
        expect(mid.is(Status.Disposed)).toBe(false);
        expect(r1.is(Status.Disposed)).toBe(false);
    });

    test("a handler that declines with throw err passes the very same Defect on", () => {
        const s = c.signal(0);
        const seen: Defect<unknown>[] = [];
        c.root((r) => {
            r.recover((err) => seen.push(err));
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err);
                    throw err;
                });
                cx.recover((err) => {
                    seen.push(err);
                    throw err;
                });
                if (cx.get(s) === 1) {
                    throw "p";
                }
            });
        });
        c.set(s, 1);
        expect(seen.length).toBe(3);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[1]).toBe(seen[2]);
        expect(seen[0].error).toBe("p");
    });

    test("a handler's c.panic(err) of the PANIC it was given passes it on unchanged", () => {
        const seen: Defect<unknown>[] = [];
        let first;
        c.root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    first = err;
                    throw err;
                });
                throw "x";
            });
        });
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(first);
    });

    test("a handler that throws a REJECT Defect: the next handler sees a PANIC with its error", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        c.root((r) => {
            const bad = r.compute((cx) => cx.reject("ref"));
            r.recover((err) => seen.push(err.type + ":" + err.error));
            r.effect((cx) => {
                cx.recover(() => {
                    throw c.peek(bad);
                });
                if (cx.get(s) === 1) {
                    throw "orig";
                }
            });
        });
        c.set(s, 1);
        expect(seen).toEqual([Defect.Panic + ":ref"]);
    });

    test("a handler that returns a promise has handled the error", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let eff!: Effect;
        c.root((r) => {
            eff = r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.recover(() => {
                    log.push("async handler");
                    return Promise.resolve();
                });
                if (v === 1) {
                    throw "x";
                }
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        expect(eff.is(Status.Disposed)).toBe(false);
        c.set(s, 2);
        expect(log).toEqual(["run0", "run1", "async handler", "run2"]);
    });

    test("a handler registered only in an earlier run does not take a later run's error", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            r.recover((err) => log.push("root " + err.error));
            e = r.effect((cx) => {
                const v = cx.get(s);
                if (v === 0) {
                    cx.recover(() => log.push("stale handler"));
                }
                if (v === 1) {
                    throw "second run";
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["root second run"]);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("a handler registered on the root handle after root() returned is asked", () => {
        const s = c.signal(0);
        const log: unknown[] = [];
        const a = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "later";
                }
            });
        });
        a.recover((err) => log.push(err.error));
        expect(() => c.set(s, 1)).not.toThrow();
        expect(log).toEqual(["later"]);
    });
});

describe("surviving a failure", () => {
    test("an effect that fails on every other write is asked once per failure", () => {
        const s = c.signal(0);
        let asked = 0;
        c.root((r) => {
            r.effect((cx) => {
                cx.recover(() => {
                    asked++;
                });
                if (cx.get(s) % 2 === 1) {
                    throw "odd";
                }
            });
        });
        for (let i = 1; i <= 6; i++) {
            c.set(s, i);
        }
        expect(asked).toBe(3);
    });

    test("a parent that takes its child's failure: the child is gone, the parent makes a new one on its next run", () => {
        const s = c.signal(0);
        const show = c.signal(1);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.get(show);
                cx.recover((err) => log.push("parent took " + err.error));
                cx.effect((cx2) => {
                    const v = cx2.get(s);
                    if (v === 1) {
                        throw "child";
                    }
                    log.push("child " + v);
                });
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        c.set(show, 2);
        c.set(s, 3);
        expect(log).toEqual(["child 0", "parent took child", "child 2", "child 3"]);
    });

    test("a child's error the parent takes leaves the parent's cleanups and other children alone", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let other!: Effect;
        c.root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => log.push("parent cleanup"));
                cx.recover((err) => log.push("parent:" + err.error));
                cx.effect((cx2) => {
                    if (cx2.get(s) === 1) {
                        throw "bad child";
                    }
                });
                other = cx.effect((cx2) => {
                    log.push("other:" + cx2.get(s));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["other:0", "parent:bad child", "other:1"]);
        expect(other.is(Status.Disposed)).toBe(false);
    });

    test("two readers of a failing compute: the one that handles it lives, the other fails the writer", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const k = c.compute((cc) => {
            if (cc.get(s) === 1) {
                throw "k";
            }
            return cc.get(s);
        });
        const e1 = c.effect((cx) => {
            cx.get(k);
        });
        let e2!: Effect;
        c.root((r) => {
            e2 = r.effect((cx) => {
                cx.recover(() => log.push("h"));
                cx.get(k);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(c.peek(k));
        expect(e1.is(Status.Disposed)).toBe(true);
        expect(e2.is(Status.Disposed)).toBe(false);
        expect(log).toEqual(["h"]);
    });

    test("an effect whose own handler takes a failed read stays subscribed, and runs again when the compute recovers", () => {
        const s = c.signal(1);
        const x = c.compute((cx) => {
            const v = cx.get(s);
            if (v < 0) {
                throw "negative";
            }
            return v;
        });
        const seen: number[] = [];
        const errors: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    errors.push(err.type);
                    return true;
                });
                seen.push(cx.get(x));
            });
        });
        c.set(s, -1);
        c.set(s, 5);
        expect(seen).toEqual([1, 5]);
        expect(errors).toEqual([Defect.Panic]);
    });

    test("a bound effect on a compute that panics: its fn is skipped, so its last run's handler is gone and the root takes it", () => {
        const s = c.signal(0);
        const comp = c.compute(s, (v) => {
            if (v === 1) throw "bad";
            return v;
        });
        const log: (string | number)[] = [];
        let e!: Effect;
        c.root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            e = r.effect(comp, (v, cx) => {
                cx.recover((err) => log.push("own:" + err.error));
                log.push(v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual([0, "root:bad"]);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("a stable effect whose first run fails on its first read: once that recovers, it tracks the reads it never reached", () => {
        const s = c.signal(0);
        const b = c.signal("b0");
        const log: string[] = [];
        c.root((r) => {
            const a = r.compute((cx) => (cx.get(s) === 0 ? cx.reject("not yet") : cx.get(s)));
            r.effect((cx) => {
                cx.recover((err) => log.push("err " + err.error));
                log.push(cx.get(a) + " " + cx.get(b));
            }, Mode.Stable);
        });
        c.set(s, 1);
        c.set(b, "b1");
        expect(log).toEqual(["err not yet", "1 b0", "1 b1"]);
    });
});

describe("handlers that act", () => {
    test("a handler that writes a signal the node reads: the write lands in the same flush, and the node lives", () => {
        const s = c.signal(0);
        const log: (string | number)[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                cx.recover(() => {
                    log.push("h");
                    cx.set(s, 0);
                });
                const v = cx.get(s);
                log.push(v);
                if (v === 1) {
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual([0, 1, "h", 0]);
        expect(e.is(Status.Disposed)).toBe(false);
    });

    test("an own handler that refreshes the effect runs it again in the same write", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let failedOnce = false;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.recover(() => {
                    log.push("retry");
                    cx.refresh();
                });
                if (v === 1 && !failedOnce) {
                    failedOnce = true;
                    throw "flaky";
                }
                log.push("ok " + v);
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        expect(log).toEqual(["ok 0", "retry", "ok 1"]);
    });

    test("a handler that refreshes its effect forever is stopped by the runaway guard, and the engine recovers", () => {
        const s = c.signal(0);
        let eff!: Effect;
        let runs = 0;
        c.root((r) => {
            eff = r.effect((cx) => {
                runs++;
                cx.recover(() => {
                    cx.refresh(eff);
                });
                if (cx.get(s) === 1) {
                    throw "again";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(null);
        expect(runs > 1000).toBe(true);
        const t = c.signal(0);
        const seen: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                seen.push(cx.get(t));
            });
        });
        c.set(t, 1);
        expect(seen).toEqual([0, 1]);
    });

    test("an own handler that disposes the effect: nothing is thrown, and each run's cleanup ran once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("cleanup " + v));
                cx.recover(() => cx.dispose());
                if (v === 1) {
                    throw "x";
                }
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        expect(e.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual(["cleanup 0", "cleanup 1"]);
    });

    test("a root handler that disposes its own root: nothing is thrown, the root is cleaned up, its effects run no more", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect, r1!: Root;
        r1 = c.root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            e = r.effect((cx) => {
                cx.recover(() => {
                    cx.dispose(r1);
                });
                if (cx.get(s) === 1) {
                    throw "x";
                }
            });
            r.effect((cx) => {
                log.push("sib" + cx.get(s));
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(e.is(Status.Disposed)).toBe(true);
        expect(log).toContain("root cleanup");
        c.set(s, 2);
        expect(log).not.toContain("sib2");
    });

    test("a handler that registers a cleanup on its failing node and declines: the cleanup runs at the teardown", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.recover((err) => {
                        cx.cleanup(() => log.push("late cleanup"));
                        throw err;
                    });
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["root:x", "late cleanup"]);
    });

    test("an effect a root's handler creates during a flush runs, and reacts later", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                r.effect((cx) => {
                    log.push("banner " + err.error + " " + cx.get(s));
                });
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "bad";
                }
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["banner bad 1", "banner bad 2"]);
    });
});

describe("creation errors", () => {
    test("one the root takes during setup: root() returns, and the effects after it are made", () => {
        const log: string[] = [];
        const s = c.signal(0);
        let r0;
        let e!: Effect;
        expect(() => {
                r0 = c.root((r) => {
                    r.recover((err) => log.push("root " + err.error));
                    e = r.effect(() => {
                        throw "first";
                    });
                    r.effect((cx) => {
                        log.push("second " + cx.get(s));
                    });
                });
            }).not.toThrow();
        c.set(s, 1);
        expect(log).toEqual(["root first", "second 0", "second 1"]);
        expect(e.is(Status.Disposed)).toBe(true);
        c.dispose(r0);
    });

    test("one no handler takes reaches root()'s caller once: each owner is asked once, and the root is torn down", () => {
        const seen: string[] = [];
        let cleaned = false;
        const err = thrown(() => {
            c.root((r) => {
                r.cleanup(() => {
                    cleaned = true;
                });
                r.effect((cx) => {
                    cx.recover((err) => {
                        seen.push("outer");
                        throw err;
                    });
                    cx.effect(() => {
                        throw "inner";
                    });
                });
            });
        });
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("inner");
        expect(seen).toEqual(["outer"]);
        expect(cleaned).toBe(true);
    });

    test("an owner that rethrows a child's creation error: the handler that declined it is not asked again, one registered after is", () => {
        const seen: string[] = [];
        let parent!: Effect;
        expect(() =>
            c.root((r) => {
                parent = r.effect((cx) => {
                    cx.recover((err) => {
                        seen.push("first:" + err.error);
                        throw err;
                    });
                    let saved = null;
                    try {
                        cx.effect(() => {
                            throw "child";
                        });
                    } catch (e) {
                        saved = e;
                    }
                    cx.recover((err) => {
                        seen.push("second:" + err.error);
                    });
                    throw saved;
                });
            })
        ).not.toThrow();
        expect(seen).toEqual(["first:child", "second:child"]);
        expect(parent.is(Status.Disposed)).toBe(false);
    });

    test("a handler an owner further up registers after declining a creation error is asked on the rethrow", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const a = c.root((r) => {
            r.recover((err) => {
                log.push("h1:" + err.error);
                throw err;
            });
            r.effect((cx) => {
                if (cx.get(s) === 0) {
                    return;
                }
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) {
                    r.recover((err) => {
                        log.push("h2:" + err.error);
                    });
                    throw e;
                }
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        expect(log).toEqual(["h1:child", "h2:child"]);
        expect(a.is(Status.Disposed)).toBe(false);
    });

    test("an owner that catches a child's creation error and then fails with its own: its handler sees both", () => {
        const seen: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("parent:" + err.error);
                });
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) { }
                throw "own";
            });
        });
        expect(seen).toEqual(["parent:child", "parent:own"]);
    });

    test("a creation error the creator catches: a handler that declined it is asked again when another node fails with the same Defect", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const bad = c.compute((cx) => {
            cx.get(s);
            throw "boom";
        });
        const log: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            try {
                r.effect((cx) => {
                    cx.get(bad);
                });
            } catch (e) {
                log.push("caught");
            }
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    cx.get(bad);
                }
            });
        });
        const err = thrown(() => c.set(t, 1));
        expect(err.error).toBe("boom");
        expect(log).toEqual(["root:boom", "caught", "root:boom"]);
    });

    test("the same in one flush: a parent catches its child's creation error, then a sibling fails with that Defect", () => {
        const t = c.signal(0);
        const bad = c.compute(() => {
            throw "broken";
        });
        const log: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                log.push("root " + err.error);
                throw err;
            });
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    try {
                        cx.effect((c2) => {
                            c2.get(bad);
                        });
                    } catch (e) {
                        log.push("caught");
                    }
                }
            });
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    cx.get(bad);
                }
            });
        });
        const err = thrown(() => c.set(t, 1));
        expect(err.error).toBe("broken");
        expect(log).toEqual(["root broken", "caught", "root broken"]);
    });

    test("a child a cleanup creates that fails at creation: the owner's handler is asked once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            r.effect((cx) => {
                cx.get(s);
                cx.recover((err) => {
                    log.push("owner:" + err.error);
                    throw err;
                });
                cx.cleanup(() => {
                    cx.effect(() => {
                        throw "child";
                    });
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("child");
        expect(log).toEqual(["owner:child", "root:child"]);
    });

    test("a handler registered after a child failed in the root fn is not asked about it: root() throws", () => {
        const log: unknown[] = [];
        const err = thrown(() =>
            c.root((r) => {
                r.effect(() => {
                    throw "early";
                });
                r.recover((err) => log.push(err.error));
            })
        );
        expect(err.error).toBe("early");
        expect(log).toEqual([]);
    });

    test("an effect created in a root's cleanup during its dispose(): the cleanup fails with a PANIC the root's handler sees", () => {
        const seen: Defect<unknown>[] = [];
        const a = c.root((r) => {
            r.recover((err) => seen.push(err));
            r.cleanup(() => {
                r.effect(() => {});
            });
        });
        expect(() => c.dispose(a)).not.toThrow();
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(Defect.Panic);
        expect(seen[0].error).toBeInstanceOf(Error);
    });

    test("a root() in an effect whose fn throws: the inner root is torn down, the effect's handlers get the setup error, the writer its cleanup's", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        let inner!: RootContext;
        c.root((r) => {
            r.recover((e) => seen.push(e.type + ":" + e.error));
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.root((r2) => {
                        // oxlint-disable-next-line anod/no-context-escape -- root() throws, so its context is the only handle
                        inner = r2;
                        r2.cleanup(() => {
                            throw "inner-cleanup";
                        });
                        throw "inner";
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual([Defect.Panic + ":inner"]);
        expect(inner.is(Status.Disposed)).toBe(true);
        expect(err.error).toBe("inner-cleanup");
    });

    /** The record of who declined it outlives the flush that made it: a
     *  spawn may keep the error and fail its run with it from a callback. */
    test("a spawn that keeps a child's creation error and fails with it later doesn't ask its owners again", () => {
        const seen: unknown[] = [];
        let fail!: () => void;
        c.root((r) => {
            r.recover((err) => {
                seen.push(err.error);
                throw err;
            });
            r.spawn((c) => {
                let kept: unknown;
                try {
                    c.effect(() => {
                        throw "child";
                    });
                } catch (err) {
                    kept = err;
                }
                c.suspend((_resolve, reject) => {
                    fail = () => reject(kept);
                }, () => {}, (err) => {
                    throw err;
                });
            });
        });
        expect(seen).toEqual(["child"]);
        const err = thrown(fail);
        expect(err.error).toBe("child");
        expect(seen).toEqual(["child"]);
    });
});

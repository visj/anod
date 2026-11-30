import { describe, test, expect, errorsOf, thrown } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Effect, EffectReader, Spawn, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick);


/**
 * Errors thrown by cleanups and finalizers: which handlers are asked,
 * what reaches the caller, and in what order. See also
 * cleanup-order.test.js and finalize.test.js.
 */
describe("a cleanup error on dispose", () => {
    test("the node's own handler takes it: dispose() returns, and the owners are not asked", () => {
        const seen: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => seen.push("root:" + e.error));
            r.effect((cx) => {
                cx.recover((e) => seen.push("own:" + e.error));
                cx.cleanup(() => {
                    throw "c";
                });
            });
        });
        expect(() => c.dispose(r)).not.toThrow();
        expect(seen).toEqual(["own:c"]);
    });

    test("the node's own handler declines it: the owner's handler takes the very same Defect", () => {
        const seen: Defect<unknown>[] = [];
        const r = c.root((r) => {
            r.recover((e) => seen.push(e));
            r.effect((cx) => {
                cx.recover((e) => {
                    seen.push(e);
                    throw e;
                });
                cx.cleanup(() => {
                    throw "c";
                });
            });
        });
        expect(() => c.dispose(r)).not.toThrow();
        expect(seen.length).toBe(2);
        expect(seen[1]).toBe(seen[0]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("unhandled, the errors reach dispose() in the order they happened: children last made first, then the own cleanups", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => {
                log.push("rc1");
                throw "rc1";
            });
            r.cleanup(() => {
                log.push("rc2");
                throw "rc2";
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("A");
                    throw "A";
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("B");
                    throw "B";
                });
            });
        });
        const err = thrown(() => c.dispose(r));
        expect(log).toEqual(["B", "A", "rc2", "rc1"]);
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["B", "A", "rc2", "rc1"]);
    });

    test("a handler takes the first of two: dispose() throws the second alone, without asking a handler", () => {
        const seen: unknown[] = [];
        const r = c.root((r) => {
            r.recover((e) => seen.push(e.error));
            r.cleanup(() => {
                throw "c1";
            });
            r.cleanup(() => {
                throw "c2";
            });
        });
        const err = thrown(() => c.dispose(r));
        expect(seen).toEqual(["c2"]);
        expect(err.error).toBe("c1");
        expect(err.inner).toBe(null);
    });

    /** Changed 2026-11-28: a compute has no owner, so disposed on its
     *  own, the flush throws its teardown's error. */
    test("a compute's teardown error goes to its root's handler when the root disposes it, and is thrown when disposed on its own", () => {
        const log: string[] = [];
        let d1, d2!: Compute<number>;
        const r = c.root((r) => {
            r.recover((err) => log.push("root " + err.error));
            d1 = r.compute((cx) => {
                cx.cleanup(() => {
                    throw "with root";
                });
                return 1;
            });
            d2 = r.compute((cx) => {
                cx.cleanup(() => {
                    throw "alone";
                });
                return 2;
            });
            c.peek(d1);
            c.peek(d2);
        });
        expect(thrown(() => c.dispose(d2)).error).toBe("alone");
        expect(log).toEqual([]);
        expect(() => c.dispose(r)).not.toThrow();
        expect(log).toEqual(["root with root"]);
    });

    test("a child and then its root disposed in one batch: the root's handler is asked once", () => {
        const log: string[] = [];
        let child!: Effect;
        const r = c.root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            child = r.effect((cx) => cx.cleanup(() => {
                throw "c";
            }));
        });
        c.batch(() => {
            c.dispose(r);
            c.dispose(child);
        });
        expect(log).toEqual(["root:c"]);
    });

    test("a dispose() inside a batch: the batch throws it once its fn has returned", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => {
                throw "cleanup";
            });
        });
        const err = thrown(() =>
            c.batch(() => {
                c.dispose(r);
                log.push("after dispose");
            })
        );
        expect(log).toEqual(["after dispose"]);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("cleanup");
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a cleanup that disposes another root whose cleanup throws unhandled: the writer gets it", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const b = c.root((r) => {
            r.cleanup(() => {
                log.push("b");
                throw "b cleanup";
            });
        });
        const a = c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                cx.cleanup(() => {
                    log.push("a");
                    cx.dispose(b);
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("b cleanup");
        expect(log).toEqual(["a", "b"]);
        expect(b.is(Status.Disposed)).toBe(true);
        expect(a.is(Status.Disposed)).toBe(false);
    });

    test("a cleanup that writes what fails another tree's effect: dispose() throws that effect's error", () => {
        const s = c.signal(0);
        let eb!: Effect;
        c.root((b) => {
            eb = b.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "B";
                }
            });
        });
        const a = c.root((r) => {
            r.cleanup(() => r.set(s, 1));
        });
        const err = thrown(() => c.dispose(a));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("B");
        expect(eb.is(Status.Disposed)).toBe(true);
        expect(a.is(Status.Disposed)).toBe(true);
    });

    test("a root whose cleanup throws and whose task a waiter elsewhere awaits: the cleanup's error first, the waiter's PANIC behind", () => {
        let task!: Task<void>;
        const r = c.root((r) => {
            r.cleanup(() => {
                throw "rc";
            });
            task = r.task((cx) => {
                cx.suspend(() => {});
            });
        });
        c.root((r2) => {
            r2.spawn((cx) => {
                cx.suspend(task, (v) => v);
            });
        });
        const err = thrown(() => c.dispose(r));
        expect(err.error).toBe("rc");
        expect(err.inner!.length).toBe(1);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect((err.inner![0].error as Error).message).toBe("Awaited task was disposed");
    });

    test("on a disposed node's kept context, a cleanup or finalizer runs at once, and a handler is never asked", () => {
        let kept!: EffectReader;
        const r = c.root((r) => {
            r.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
                kept = cx;
            });
        });
        c.dispose(r);
        const log: string[] = [];
        kept.cleanup(() => log.push("cleanup"));
        kept.finalize(() => log.push("finalize"));
        kept.recover(() => log.push("recover"));
        expect(log).toEqual(["cleanup", "finalize"]);
    });
});

describe("a cleanup error on a re-run", () => {
    test("a child whose own handler takes its cleanup error as its parent re-runs: the parent is not asked", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("parent " + err.error));
                cx.effect((cx2) => {
                    cx2.recover((err) => log.push("child " + err.error));
                    cx2.cleanup(() => {
                        if (v === 0) {
                            throw "cc";
                        }
                    });
                });
                log.push("run " + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run 0", "child cc", "run 1"]);
    });

    test("a failing node its owner takes is torn down in full: the re-run's teardown, the handler, then the disposal", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect, kid!: Effect;
        c.root((r) => {
            r.recover(() => log.push("root"));
            e = r.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                kid = cx.effect((c2) => {
                    c2.cleanup(() => log.push("kid cleanup"));
                });
                if (cx.get(s) === 1) {
                    throw "x";
                }
            });
        });
        log.length = 0;
        c.set(s, 1);
        expect(log).toEqual(["kid cleanup", "cleanup", "root", "kid cleanup", "cleanup"]);
        expect(e.is(Status.Disposed)).toBe(true);
        expect(kid.is(Status.Disposed)).toBe(true);
    });

    test("a cleanup that throws, taken by the node's own handler: the old run's child is still disposed and stops reacting", () => {
        const s = c.signal(0);
        const other = c.signal(0);
        const log: string[] = [];
        let child = null as Effect | null;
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
        const first = child!;
        c.set(s, 1);
        expect(first.is(Status.Disposed)).toBe(true);
        log.length = 0;
        c.set(other, 1);
        expect(log).toEqual(["child1"]);
    });

    test("a cleanup that throws a REFUSE fails a compute's re-run with a PANIC, before its fn", () => {
        const s = c.signal(0);
        const bad = c.compute((cx) => cx.refuse("refused"));
        let calls = 0;
        const a = c.compute((cx) => {
            calls++;
            const v = cx.get(s);
            if (v === 0) {
                cx.cleanup(() => {
                    throw c.peek(bad);
                });
            }
            return v;
        });
        expect(c.peek(a)).toBe(0);
        c.set(s, 1);
        const v = c.peek(a);
        expect((v as Defect).type).toBe(Defect.Panic);
        expect((v as Defect).error).toBe("refused");
        expect(calls).toBe(1);
        c.set(s, 2);
        expect(c.peek(a)).toBe(2);
        expect(calls).toBe(2);
    });

    test("a node that failed already, whose cleanup throws: the handler is asked about the run's error once, the writer gets both", () => {
        const s = c.signal(0);
        const seen: unknown[] = [];
        c.root((r) => {
            r.recover((e) => {
                seen.push(e.error);
                throw e;
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["run"]);
        expect(errorsOf(err)).toEqual(["run", "cleanup"]);
    });
});

describe("a finalizer error", () => {
    test("in a run that succeeded, the effect's own handler takes it: it lives on and re-runs", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let eff!: Effect;
        c.root((r) => {
            eff = r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.recover((err) => log.push("own:" + err.error));
                cx.finalize(() => {
                    if (v === 1) {
                        throw "fin";
                    }
                });
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run0", "run1", "own:fin", "run2"]);
        expect(eff.is(Status.Disposed)).toBe(false);
    });

    test("every finalizer runs in registration order: the first error goes to the handler, the second to the writer", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 0) {
                    return;
                }
                cx.recover((err) => {
                    log.push("recover:" + err.error);
                });
                cx.finalize(() => {
                    log.push("f1");
                    throw "e1";
                });
                cx.finalize(() => {
                    log.push("f2");
                    throw "e2";
                });
                cx.finalize(() => {
                    log.push("f3");
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(log).toEqual(["f1", "f2", "f3", "recover:e1"]);
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["e2"]);
    });

    test("in a run that failed, unhandled: the run's error is main, the finalizer's behind it", () => {
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.finalize(() => {
                        throw "fin";
                    });
                    throw "run";
                }
            });
        });
        expect(errorsOf(thrown(() => c.set(s, 1)))).toEqual(["run", "fin"]);
    });

    test("of a spawn in flight that a re-run interrupts: the old run's handler takes it, and the new run goes on", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("rec" + v + " " + err.error));
                cx.finalize(() => {
                    log.push("fin " + v);
                    if (v === 0) {
                        throw "fin0";
                    }
                });
                cx.suspend(tick(), () => {
                    log.push("done " + v);
                });
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        await settle();
        expect(log).toEqual(["fin 0", "rec0 fin0", "done 1", "fin 1"]);
    });

    test("of a spawn in flight that a re-run interrupts, with no handler in the run: the owner takes it and the spawn is disposed", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let sp!: Spawn;
        c.root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
            });
            sp = r.spawn((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.finalize(() => {
                    if (v === 0) {
                        throw "finalizer";
                    }
                });
                cx.suspend(new Promise(() => {}), () => { });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "root:finalizer"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });
});

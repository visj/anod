import { describe, test, expect, thrown } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Step, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/**
 * Cycles are unsupported, but they must never hang or leave the graph
 * silently inconsistent: a node a cycle reaches fails with a PANIC
 * holding Error("Cycle detected"), and recovers once the cycle is broken.
 */


/** Whether x looks like a Defect: a value anod hands out for an error. */
function isDefect(x: unknown): x is Defect {
    return x !== null && typeof x === "object" && "error" in x && "type" in x && "inner" in x;
}

/** Whether x is the Defect a cycle gives: a PANIC holding Error("Cycle detected"). */
function isCycle(x: unknown): x is Defect<Error> {
    return isDefect(x) && x.type === Defect.Panic && x.error instanceof Error && x.error.message === "Cycle detected";
}

describe("cycles between computes", () => {
    test("a compute that reads itself fails with ILLEGAL_READ, through c.get() or c.error()", () => {
        const s = c.signal(0);
        let a!: Compute<0>;
        a = c.compute((c) => (c.get(s) > 0 ? c.get(a) : 0));
        c.set(s, 1);
        expect((c.peek(a) as Defect<Error>).error.message).toBe("Cannot read a disposed node or yourself");

        let b!: Compute<number>;
        b = c.compute((c) => {
            if (b !== void 0) {
                c.error(b);
            }
            return 1;
        }, void 0, Mode.Lazy);
        c.peek(b);
        c.refresh(b);
        expect(b.is(Status.Error)).toBe(true);
        expect((c.peek(b) as Defect<Error>).error.message).toBe("Cannot read a disposed node or yourself");
    });

    test("a cycle closed by a write is a Cycle detected PANIC", () => {
        const flip = c.signal(false);
        let y!: Compute<number>;
        const x = c.compute((c) => (c.get(flip) ? c.get(y) + 1 : 0));
        y = c.compute((c) => c.get(x) + 1);
        c.effect((c) => {
            try {
                c.get(x);
                c.get(y);
            } catch (e) { }
        });
        c.set(flip, true);
        expect(x.is(Status.Error)).toBe(true);
        expect(isCycle(c.peek(x))).toBe(true);
        expect((c.peek(x) as Defect).inner).toBe(null);
    });

    test("a cycle closed while the running compute is pending is reported, not read stale", () => {
        /** The flip reaches x through a compute, so x is pending, not stale, when its run closes the cycle. */
        const flip = c.signal(false);
        const f = c.compute((c) => c.get(flip));
        let y!: Compute<number>;
        const x = c.compute((c) => (c.get(f) ? c.get(y) + 1 : 0));
        y = c.compute((c) => c.get(x) + 1);
        c.effect((c) => {
            try {
                c.get(x);
                c.get(y);
            } catch (e) { }
        });
        c.set(flip, true);
        expect(isCycle(c.peek(x))).toBe(true);
        expect(isCycle(c.peek(y))).toBe(true);
    });

    test("after a cycle is detected in a nested walk, a compute over the failed node is not left stale", () => {
        const flip = c.signal(false), s2 = c.signal(0), s3 = c.signal(0);
        let y!: Compute<number>;
        const x = c.compute((c) => (c.get(flip) ? c.get(y) : 0));
        const p = c.compute((c) => c.get(x) + 1);
        y = c.compute((c) => c.get(p) + c.get(s2));
        const q = c.compute((c) => {
            c.error(x);
            return 7;
        });
        const z = c.compute((c) => c.get(q) + c.get(s3));
        c.effect((c) => { c.get(z); });
        expect(c.peek(y)).toBe(1);
        c.set(flip, true);
        expect(x.is(Status.Error)).toBe(true);
        expect(isDefect(c.peek(p))).toBe(true);
        expect(isDefect(c.peek(y))).toBe(true);
    });

    test("a cycle through four single-dep computes is reported, and recovers when the gate closes", () => {
        const gate = c.signal(false);
        let c4!: Compute<number>;
        const x = c.compute((c) => (c.get(gate) ? c.get(c4) + 1 : 0));
        const c1 = c.compute((c) => c.get(x) + 1);
        const c2 = c.compute((c) => c.get(c1) + 1);
        const c3 = c.compute((c) => c.get(c2) + 1);
        c4 = c.compute((c) => c.get(c3) + 1);
        c.effect((c) => {
            c.error(c4);
            c.error(x);
        });
        c.set(gate, true);
        expect(isCycle(c.peek(x))).toBe(true);
        expect(isCycle(c.peek(c4))).toBe(true);
        c.set(gate, false);
        expect([c.peek(x), c.peek(c1), c.peek(c4)]).toEqual([0, 1, 4]);
    });

    test("a cycle met while scanning a compute's later deps is reported, and later writes propagate again", () => {
        const gate = c.signal(false), z = c.signal(0);
        let y!: Compute<number>;
        const x = c.compute((c) => {
            const a = c.get(z);
            return c.get(gate) ? a + c.get(y) : a;
        });
        const m = c.compute((c) => c.get(z) + c.get(x));
        y = c.compute((c) => c.get(z) + c.get(m));
        c.effect((c) => {
            c.error(y);
            c.error(x);
        });
        c.set(gate, true);
        expect([isCycle(c.peek(x)), isCycle(c.peek(m)), isCycle(c.peek(y))]).toEqual([true, true, true]);
        c.set(gate, false);
        c.set(z, 1);
        expect([c.peek(x), c.peek(m), c.peek(y)]).toEqual([1, 2, 3]);
    });

    test("a cycle closed through an untracked get() inside a run is reported, never a stale value", () => {
        const gate = c.signal(false);
        let y!: Compute<number>;
        const x = c.compute((c) => (c.get(gate) ? (c.peek(y) as number) + 1 : 0));
        y = c.compute((c) => c.get(x) + 1);
        c.effect((c) => { c.error(y); });
        c.set(gate, true);
        expect(isCycle(c.peek(x))).toBe(true);
        expect(isCycle(c.peek(y))).toBe(true);
    });

    test("a cycle through a STABLE compute is reported and recovers", () => {
        const gate = c.signal(false);
        let y!: Compute<number>;
        const x = c.compute((c) => (c.get(gate) ? c.get(y) : 0));
        y = c.compute((c) => c.get(x) + 1, void 0, Mode.Stable);
        c.effect((c) => {
            c.error(y);
            c.error(x);
        });
        c.set(gate, true);
        expect([isCycle(c.peek(x)), isCycle(c.peek(y))]).toEqual([true, true]);
        c.set(gate, false);
        expect([c.peek(x), c.peek(y)]).toEqual([0, 1]);
    });

    test("a cycle closed through a bound compute is reported, as through an unbound one", () => {
        const s = c.signal(1), gate = c.signal(false);
        let b!: Compute<number>;
        const x = c.compute((c) => {
            const v = c.get(s);
            if (c.get(gate)) {
                c.get(b);
            }
            return v * 10;
        });
        b = c.compute(x, (v) => v + 1, void 0, Mode.Lazy);
        c.batch(() => {
            c.set(gate, true);
            c.set(s, 2);
        });
        expect(isCycle(c.peek(x))).toBe(true);
        expect(isCycle(c.peek(b))).toBe(true);

        const t = c.signal(1), gate2 = c.signal(false);
        let u!: Compute<number>;
        const w = c.compute((c) => {
            const v = c.get(t);
            if (c.get(gate2)) {
                c.get(u);
            }
            return v * 10;
        });
        u = c.compute((c) => c.get(w) + 1, void 0, Mode.Lazy);
        c.batch(() => {
            c.set(gate2, true);
            c.set(t, 2);
        });
        expect(isCycle(c.peek(u))).toBe(true);
    });

    test("a cycle between two EAGER computes fails them with Cycle detected", () => {
        const on = c.signal(false);
        let b!: Compute<number>;
        const a = c.compute((c) => (c.get(on) ? c.get(b) + 1 : 0), void 0, Mode.Eager);
        b = c.compute((c) => c.get(a) + 1, void 0, Mode.Eager);
        expect(() => c.set(on, true)).not.toThrow();
        expect(isCycle(c.peek(a))).toBe(true);
        expect(isCycle(c.peek(b))).toBe(true);
    });

    test("c.loading() and c.error() of a compute that is running throw Cycle detected, as c.get() does", () => {
        let x!: Compute<number>;
        let made = false;
        const log: unknown[] = [];
        x = c.compute((c) => {
            if (!made) {
                made = true;
                /** A compute's context makes no effects: an unowned root does. */
                c.root((r) => {
                    r.effect((c) => {
                        try {
                            log.push(c.loading(x));
                        } catch (e) {
                            log.push(e.message);
                        }
                        try {
                            log.push(c.error(x));
                        } catch (e) {
                            log.push(e.message);
                        }
                    });
                });
            }
            return 10;
        }, void 0, Mode.Lazy);
        c.peek(x);
        expect(log).toEqual(["Cycle detected", "Cycle detected"]);
        expect(c.peek(x)).toBe(10);
    });

    test("an effect over a node in a cycle sees the Defect, then values again once the cycle breaks", () => {
        const flip = c.signal(false), s = c.signal(1);
        let b!: Compute<number>;
        const a = c.compute((c) => (c.get(flip) ? c.get(b) + 1 : c.get(s)));
        b = c.compute((c) => c.get(a) + 1);
        const seen: unknown[] = [];
        c.effect((c) => {
            const err = c.error(a);
            seen.push(err !== null ? isCycle(err) : [c.get(a), c.get(b)]);
        });
        c.set(flip, true);
        expect(a.is(Status.Error)).toBe(true);
        c.set(flip, false);
        c.set(s, 5);
        expect(seen).toEqual([[1, 2], true, [1, 2], [5, 6]]);
        expect(a.is(Status.Error)).toBe(false);
    });

    test("a cycle between two computes that are only pending ends in Cycle detected, not a hang", () => {
        /** a and b read each other through their first dep, and each is
         *  only pending when pulled: the check must not descend forever. */
        const s = c.signal(0), s2 = c.signal(0);
        const x = c.compute((c) => c.get(s));
        const y = c.compute((c) => c.get(s2));
        let b!: Compute<number>;
        let mode = 0;
        const a = c.compute((c) => (mode === 0 ? c.get(x) : c.get(b) + c.get(y)));
        b = c.compute((c) => c.get(a) + 1);
        expect([c.peek(a), c.peek(b)]).toEqual([0, 1]);
        mode = 1;
        c.set(s, 1);
        expect([isCycle(c.peek(a)), isCycle(c.peek(b))]).toEqual([true, true]);
        c.set(s2, 1);
        expect(isCycle(c.peek(a))).toBe(true);
    });
});

describe("a cycle met while a flush checks what to run", () => {
    /** Builds a and b, which read each other once `mode` flips, both
     *  already failed with Cycle detected; y over s2 feeds a. */
    function cycle() {
        const s = c.signal(0), s2 = c.signal(0);
        const x = c.compute((c) => c.get(s));
        const y = c.compute((c) => c.get(s2));
        let b!: Compute<number>;
        let mode = 0;
        const a = c.compute((c) => (mode === 0 ? c.get(x) : c.get(b) + c.get(y)));
        b = c.compute((c) => c.get(a) + 1);
        c.peek(a);
        c.peek(b);
        mode = 1;
        c.set(s, 1);
        c.peek(a);
        c.peek(b);
        return { a, s2 };
    }

    test("an effect whose check meets the cycle does not deafen an unrelated effect in the same flush", () => {
        const { a, s2 } = cycle();
        const log: string[] = [];
        c.effect((c) => {
            try {
                c.get(a);
            } catch (err) { }
            log.push("E1");
        });
        const other = c.signal(0);
        c.effect((c) => {
            c.get(s2);
            c.get(other);
            log.push("E2");
        });
        log.length = 0;
        try {
            c.set(s2, 1);
        } catch (err) {
            /** The cycle may reach the writer. */
        }
        expect(log).toContain("E2");
        log.length = 0;
        c.set(other, 1);
        expect(log).toEqual(["E2"]);
    });

    test("an EAGER compute whose check meets the cycle does not deafen an unrelated effect in the same flush", () => {
        const { a, s2 } = cycle();
        c.compute((c) => {
            try {
                return c.get(a);
            } catch (err) {
                return -1;
            }
        }, void 0, Mode.Eager);
        const log: string[] = [];
        const other = c.signal(0);
        c.effect((c) => {
            c.get(s2);
            c.get(other);
            log.push("E2");
        });
        log.length = 0;
        try {
            c.set(s2, 1);
        } catch (err) {
            /** The cycle may reach the writer. */
        }
        expect(log).toContain("E2");
        log.length = 0;
        c.set(other, 1);
        expect(log).toEqual(["E2"]);
    });
});

describe("deep chains", () => {
    test("deep acyclic chains, of single-dep and two-dep computes, are not mistaken for cycles", () => {
        const s = c.signal(0);
        let one = s;
        /** Deeper than the walk's first cycle check, at 1024. */
        for (let i = 0; i < 1500; i++) {
            const p = one;
            one = c.compute((c) => c.get(p) + 1);
        }
        c.set(s, 1);
        expect(c.peek(one)).toBe(1501);

        const k = c.signal(1);
        let two = c.compute((c) => c.get(s));
        /** Every link reads k: a write to it re-runs the chain recursively, so it is kept well within the stack. */
        for (let i = 0; i < 600; i++) {
            const p = two;
            two = c.compute((c) => c.get(p) + c.get(k));
        }
        expect(c.peek(two)).toBe(601);
        c.set(s, 10);
        expect(c.peek(two)).toBe(610);
        c.set(k, 2);
        expect(c.peek(two)).toBe(1210);
    });

    test("a cycle closed at the bottom of a 600-deep chain is reported, and the chain recovers", () => {
        const gate = c.signal(false), k = c.signal(1);
        let top!: Compute<number>;
        const c0 = c.compute((c) => (c.get(gate) ? c.get(top) : 0) + c.get(k));
        const chain = [c0];
        for (let i = 0; i < 600; i++) {
            const p = chain[i];
            chain.push(c.compute((c) => c.get(p) + c.get(k)));
        }
        top = chain[600];
        const seen: unknown[] = [];
        c.effect((c) => {
            const err = c.error(top);
            seen.push(err !== null ? isCycle(err) : c.get(top));
        });
        c.set(gate, true);
        expect([isCycle(c.peek(c0)), isCycle(c.peek(chain[300]))]).toEqual([true, true]);
        c.set(gate, false);
        expect([c.peek(c0), c.peek(chain[300]), c.peek(top)]).toEqual([1, 301, 601]);
        c.set(k, 2);
        expect(seen).toEqual([601, true, 601, 1202]);
    });

    test("a cycle closed at the bottom of a single-dep chain 600 deep is reported as at 10 deep, and the chain recovers", () => {
        /** Past NOTIFY_DEPTH a single-dep chain is checked on a stack of its
         *  own: the running node it meets there is the same cycle. */
        const run = (depth: number, bound: boolean) => {
            const gate = c.signal(false);
            const k = c.signal(1);
            let top!: Compute<number>;
            const x = c.compute((c) => (c.get(gate) ? c.get(top) : 0) + c.get(k));
            let p: Compute<number> = x;
            for (let i = 0; i < depth; i++) {
                const q = p;
                p = bound ? c.compute(q, (v: number) => v + 1) : c.compute((c) => c.get(q) + 1);
            }
            top = p;
            const seen: (number | boolean)[] = [];
            const e = c.effect((c) => {
                const err = c.error(top);
                seen.push(err !== null ? isCycle(err) : c.get(top) - depth);
            });
            c.set(gate, true);
            const mid = isCycle(c.peek(x));
            c.set(gate, false);
            c.set(k, 5);
            c.dispose(e);
            return [mid, (c.peek(top) as number) - depth, seen];
        };
        const want = [true, 5, [1, true, 1, 5]];
        expect(run(10, false)).toEqual(want);
        expect(run(600, false)).toEqual(want);
        expect(run(600, true)).toEqual(want);
    });
});

describe("runaway effects", () => {
    test("an effect that always writes what it reads fails with a Cycle detected PANIC, and the graph still works", () => {
        const s = c.signal(0);
        const err = thrown(() => {
            c.effect((c) => { c.set(s, c.get(s) + 1); });
        });
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        const t = c.signal(0);
        const log: number[] = [];
        c.effect((c) => { log.push(c.get(t)); });
        c.set(t, 1);
        expect(log).toEqual([0, 1]);
    });

    test("two effects ping-ponging writes end in Cycle detected, and other effects keep working", () => {
        const x = c.signal(0), y = c.signal(0), z = c.signal(0);
        const log: number[] = [];
        c.root((c) => {
            c.effect((c) => {
                const v = c.get(x);
                if (v > 0) {
                    c.set(y, v + 1);
                }
            });
            c.effect((c) => {
                const v = c.get(y);
                if (v > 0) {
                    c.set(x, v + 1);
                }
            });
            c.effect((c) => { log.push(c.get(z)); });
        });
        const err = thrown(() => c.set(x, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        c.set(z, 1);
        c.set(z, 2);
        expect(log).toEqual([0, 1, 2]);
    });

    test("a signal a runaway effect was writing takes later batched writes", () => {
        const s = c.signal(0);
        const r = c.root((r) => {
            r.effect(s, (v, c) => {
                if (v > 0) {
                    c.set(s, v + 1);
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        c.dispose(r);
        c.batch(() => { c.set(s, 100); });
        expect(c.peek(s)).toBe(100);
    });
});

/*
 * A runaway stop with async work queued. The first stop drops the writes
 * the dead pass made, a task's as a signal's, and lets the work already
 * in flight finish once: a post's place, writes and settle, a queued
 * settle. The steps it cut off fail with the cycle. Nothing stays
 * loading for good, nor waits for an unrelated write. A second stop in
 * the same flush drops everything.
 */
describe("a runaway stop and the async work queued with it", () => {
    test("an unrelated task whose step waits behind its writes doesn't stay loading", () => {
        const s = c.signal(0);
        const u = c.signal(0);
        const w = c.signal(0);
        let q!: Task<number>;
        c.root((r) => {
            /** The runaway: writes what it reads, without end. */
            r.effect((c) => {
                const v = c.get(s);
                if (v > 0) {
                    c.set(s, v + 1);
                }
            });
            /** Unrelated: writes, then waits on a plain value. */
            q = r.task((c) => {
                const v = c.get(u);
                c.set(w, v);
                return c.suspend(v, (x: number) => x * 10);
            });
            r.effect((c) => {
                c.loading(q);
            });
        });
        expect(c.peek(q)).toBe(0);
        const err = thrown(() => c.batch(() => {
            c.set(u, 1);
            c.set(s, 1);
        }));
        expect((err.error as Error).message).toBe("Cycle detected");
        /** Settled with 10, or failed with the cycle: anything but loading. */
        expect(q.is(Status.Loading)).toBe(false);
    });

    test("a step that loops on itself is stopped, and its task fails with the cycle", () => {
        const x = c.signal(0);
        const go = c.signal(0);
        let t!: Task<number>;
        c.root((r) => {
            t = r.task<number>((c) => {
                if (c.get(go) === 0) {
                    return 0;
                }
                const loop = (v: number): Step<number> => {
                    c.set(x, v);
                    return c.suspend(v + 1, loop);
                };
                c.set(x, -1);
                return c.suspend(1, loop);
            });
            r.effect((c) => {
                c.loading(t);
            });
        });
        const err = thrown(() => c.set(go, 1));
        expect((err.error as Error).message).toBe("Cycle detected");
        expect(t.is(Status.Loading)).toBe(false);
        expect(t.is(Status.Error)).toBe(true);
    });

    test("a step queued behind its run's writes still settles", async () => {
        const x = c.signal(0);
        const go = c.signal(0);
        const n = c.signal(0);
        let t!: Task<number>;
        c.root((r) => {
            const u = r.task(() => 5);
            t = r.task<number>((c) => {
                if (c.get(go) === 0) {
                    return 0;
                }
                c.set(x, 1);
                return c.suspend(u, (v) => v);
            });
            r.effect((c) => {
                c.loading(t);
            });
            r.effect((c) => {
                if (c.get(go) !== 0) {
                    c.set(n, c.get(n) + 1);
                }
            });
        });
        const err = thrown(() => c.set(go, 1));
        expect((err.error as Error).message).toBe("Cycle detected");
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
    });

    test("a task write from the runaway's last pass is dropped, as its signal writes are", () => {
        const s = c.signal(0);
        const t = c.task(() => 0);
        const other = c.task(() => 0);
        const r = c.root((r) => {
            r.effect((c) => {
                const v = c.get(s);
                if (v > 0) {
                    c.set(s, v + 1);
                }
            });
            /** Mirrors s into the task, in every pass. */
            r.effect((c) => {
                const v = c.get(s);
                if (v > 0) {
                    c.set(t, v);
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        c.dispose(r);
        /** The last pass read s and wrote s + 1 and t = s: both dropped. The
         *  task holds the pass before's write, one behind the signal. */
        const last = c.peek(s);
        expect(last).toBeGreaterThan(1);
        expect(c.peek(t)).toBe(last - 1);
        /** And nothing of it lands later, with an unrelated task write. */
        c.set(other, 1);
        expect(c.peek(t)).toBe(last - 1);
    });


    test("a resolve called in a runaway's last pass settles its task with the flush", () => {
        const s = c.signal(0);
        const other = c.task(() => 0);
        let answer: (() => void) | null = null;
        let t!: Task<number>;
        const r = c.root((r) => {
            /** Eager: it runs again in every pass, so every pass has a fresh run to resolve. */
            t = r.task((c) => {
                const v = c.get(s);
                return c.suspend((resolve: (x: number) => void) => {
                    answer = () => resolve(v);
                });
            }, void 0, Mode.Eager);
            r.effect((c) => {
                const v = c.get(s);
                if (v > 0) {
                    c.set(s, v + 1);
                }
            });
            /** Answers the task's current run, from a run: the settle is queued. */
            r.effect((c) => {
                if (c.get(s) > 0 && answer !== null) {
                    answer();
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        const loading = t.is(Status.Loading);
        c.set(other, 1);
        expect(t.is(Status.Loading)).toBe(loading);
        c.dispose(r);
    });
});

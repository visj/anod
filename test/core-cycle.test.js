import { describe, test, expect } from "#test-runner";
import { signal, root, batch, c, DEFER, STABLE, EAGER, ERROR, PANIC } from "#anod";

/**
 * Cycles are unsupported, but they must never hang or leave the graph
 * silently inconsistent: a node a cycle reaches fails with a PANIC
 * holding Error("Cycle detected"), and recovers once the cycle is broken.
 */

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** Whether x looks like a Defect: a value anod hands out for an error. */
function isDefect(x) {
    return x !== null && typeof x === "object" && "error" in x && "type" in x && "inner" in x;
}

/** Whether x is the Defect a cycle gives: a PANIC holding Error("Cycle detected"). */
function isCycle(x) {
    return isDefect(x) && x.type === PANIC && x.error instanceof Error && x.error.message === "Cycle detected";
}

describe("cycles between computes", () => {
    test("a compute that reads itself fails with ILLEGAL_READ, through c.val() or c.rejected()", () => {
        const s = signal(0);
        let a;
        a = c.compute((c) => (c.val(s) > 0 ? c.val(a) : 0));
        c.set(s, 1);
        expect(a.get().error.message).toBe("Cannot read a disposed node or yourself");

        let b;
        b = c.compute((c) => {
            if (b !== void 0) {
                c.rejected(b);
            }
            return 1;
        }, void 0, DEFER);
        b.get();
        b.refresh();
        expect(b.is(ERROR)).toBe(true);
        expect(b.get().error.message).toBe("Cannot read a disposed node or yourself");
    });

    test("a cycle closed by a write is a Cycle detected PANIC", () => {
        const flip = signal(false);
        let y;
        const x = c.compute((c) => (c.val(flip) ? c.val(y) + 1 : 0));
        y = c.compute((c) => c.val(x) + 1);
        c.effect((c) => {
            try {
                c.val(x);
                c.val(y);
            } catch (e) { }
        });
        c.set(flip, true);
        expect(x.is(ERROR)).toBe(true);
        expect(isCycle(x.get())).toBe(true);
        expect(x.get().inner).toBe(null);
    });

    test("a cycle closed while the running compute is pending is reported, not read stale", () => {
        /** The flip reaches x through a compute, so x is pending, not stale, when its run closes the cycle. */
        const flip = signal(false);
        const f = c.compute((c) => c.val(flip));
        let y;
        const x = c.compute((c) => (c.val(f) ? c.val(y) + 1 : 0));
        y = c.compute((c) => c.val(x) + 1);
        c.effect((c) => {
            try {
                c.val(x);
                c.val(y);
            } catch (e) { }
        });
        c.set(flip, true);
        expect(isCycle(x.get())).toBe(true);
        expect(isCycle(y.get())).toBe(true);
    });

    test("after a cycle is detected in a nested walk, a compute over the failed node is not left stale", () => {
        const flip = signal(false), s2 = signal(0), s3 = signal(0);
        let y;
        const x = c.compute((c) => (c.val(flip) ? c.val(y) : 0));
        const p = c.compute((c) => c.val(x) + 1);
        y = c.compute((c) => c.val(p) + c.val(s2));
        const q = c.compute((c) => {
            c.rejected(x);
            return 7;
        });
        const z = c.compute((c) => c.val(q) + c.val(s3));
        c.effect((c) => { c.val(z); });
        expect(y.get()).toBe(1);
        c.set(flip, true);
        expect(x.is(ERROR)).toBe(true);
        expect(isDefect(p.get())).toBe(true);
        expect(isDefect(y.get())).toBe(true);
    });

    test("a cycle through four single-dep computes is reported, and recovers when the gate closes", () => {
        const gate = signal(false);
        let c4;
        const x = c.compute((c) => (c.val(gate) ? c.val(c4) + 1 : 0));
        const c1 = c.compute((c) => c.val(x) + 1);
        const c2 = c.compute((c) => c.val(c1) + 1);
        const c3 = c.compute((c) => c.val(c2) + 1);
        c4 = c.compute((c) => c.val(c3) + 1);
        c.effect((c) => {
            c.rejected(c4);
            c.rejected(x);
        });
        c.set(gate, true);
        expect(isCycle(x.get())).toBe(true);
        expect(isCycle(c4.get())).toBe(true);
        c.set(gate, false);
        expect([x.get(), c1.get(), c4.get()]).toEqual([0, 1, 4]);
    });

    test("a cycle met while scanning a compute's later deps is reported, and later writes propagate again", () => {
        const gate = signal(false), z = signal(0);
        let y;
        const x = c.compute((c) => {
            const a = c.val(z);
            return c.val(gate) ? a + c.val(y) : a;
        });
        const m = c.compute((c) => c.val(z) + c.val(x));
        y = c.compute((c) => c.val(z) + c.val(m));
        c.effect((c) => {
            c.rejected(y);
            c.rejected(x);
        });
        c.set(gate, true);
        expect([isCycle(x.get()), isCycle(m.get()), isCycle(y.get())]).toEqual([true, true, true]);
        c.set(gate, false);
        c.set(z, 1);
        expect([x.get(), m.get(), y.get()]).toEqual([1, 2, 3]);
    });

    test("a cycle closed through an untracked get() inside a run is reported, never a stale value", () => {
        const gate = signal(false);
        let y;
        const x = c.compute((c) => (c.val(gate) ? y.get() + 1 : 0));
        y = c.compute((c) => c.val(x) + 1);
        c.effect((c) => { c.rejected(y); });
        c.set(gate, true);
        expect(isCycle(x.get())).toBe(true);
        expect(isCycle(y.get())).toBe(true);
    });

    test("a cycle through a STABLE compute is reported and recovers", () => {
        const gate = signal(false);
        let y;
        const x = c.compute((c) => (c.val(gate) ? c.val(y) : 0));
        y = c.compute((c) => c.val(x) + 1, void 0, STABLE);
        c.effect((c) => {
            c.rejected(y);
            c.rejected(x);
        });
        c.set(gate, true);
        expect([isCycle(x.get()), isCycle(y.get())]).toEqual([true, true]);
        c.set(gate, false);
        expect([x.get(), y.get()]).toEqual([0, 1]);
    });

    test("a cycle closed through a bound compute is reported, as through an unbound one", () => {
        const s = signal(1), gate = signal(false);
        let b;
        const x = c.compute((c) => {
            const v = c.val(s);
            if (c.val(gate)) {
                c.val(b);
            }
            return v * 10;
        });
        b = c.compute(x, (v) => v + 1, void 0, DEFER);
        batch(() => {
            c.set(gate, true);
            c.set(s, 2);
        });
        expect(isCycle(x.get())).toBe(true);
        expect(isCycle(b.get())).toBe(true);

        const t = signal(1), gate2 = signal(false);
        let u;
        const w = c.compute((c) => {
            const v = c.val(t);
            if (c.val(gate2)) {
                c.val(u);
            }
            return v * 10;
        });
        u = c.compute((c) => c.val(w) + 1, void 0, DEFER);
        batch(() => {
            c.set(gate2, true);
            c.set(t, 2);
        });
        expect(isCycle(u.get())).toBe(true);
    });

    test("a cycle between two EAGER computes fails them with Cycle detected", () => {
        const on = signal(false);
        let b;
        const a = c.compute((c) => (c.val(on) ? c.val(b) + 1 : 0), void 0, EAGER);
        b = c.compute((c) => c.val(a) + 1, void 0, EAGER);
        thrown(() => c.set(on, true));
        expect(isCycle(a.get())).toBe(true);
        expect(isCycle(b.get())).toBe(true);
    });

    test("c.pending() and c.rejected() of a compute that is running throw Cycle detected, as c.val() does", () => {
        let x;
        let made = false;
        const log = [];
        x = c.compute(() => {
            if (!made) {
                made = true;
                c.effect((c) => {
                    try {
                        log.push(c.pending(x));
                    } catch (e) {
                        log.push(e.message);
                    }
                    try {
                        log.push(c.rejected(x));
                    } catch (e) {
                        log.push(e.message);
                    }
                });
            }
            return 10;
        }, void 0, DEFER);
        x.get();
        expect(log).toEqual(["Cycle detected", "Cycle detected"]);
        expect(x.get()).toBe(10);
    });

    test("an effect over a node in a cycle sees the Defect, then values again once the cycle breaks", () => {
        const flip = signal(false), s = signal(1);
        let b;
        const a = c.compute((c) => (c.val(flip) ? c.val(b) + 1 : c.val(s)));
        b = c.compute((c) => c.val(a) + 1);
        const seen = [];
        c.effect((c) => {
            const err = c.rejected(a);
            seen.push(err !== null ? isCycle(err) : [c.val(a), c.val(b)]);
        });
        c.set(flip, true);
        expect(a.is(ERROR)).toBe(true);
        c.set(flip, false);
        c.set(s, 5);
        expect(seen).toEqual([[1, 2], true, [1, 2], [5, 6]]);
        expect(a.is(ERROR)).toBe(false);
    });
});

describe("deep chains", () => {
    test("deep acyclic chains, of single-dep and two-dep computes, are not mistaken for cycles", () => {
        const s = signal(0);
        let one = s;
        /** Deeper than the walk's first cycle check, at 1024. */
        for (let i = 0; i < 1500; i++) {
            const p = one;
            one = c.compute((c) => c.val(p) + 1);
        }
        c.set(s, 1);
        expect(one.get()).toBe(1501);

        const k = signal(1);
        let two = c.compute((c) => c.val(s));
        /** Every link reads k: a write to it re-runs the chain recursively, so it is kept well within the stack. */
        for (let i = 0; i < 600; i++) {
            const p = two;
            two = c.compute((c) => c.val(p) + c.val(k));
        }
        expect(two.get()).toBe(601);
        c.set(s, 10);
        expect(two.get()).toBe(610);
        c.set(k, 2);
        expect(two.get()).toBe(1210);
    });

    test("a cycle closed at the bottom of a 600-deep chain is reported, and the chain recovers", () => {
        const gate = signal(false), k = signal(1);
        let top;
        const c0 = c.compute((c) => (c.val(gate) ? c.val(top) : 0) + c.val(k));
        const chain = [c0];
        for (let i = 0; i < 600; i++) {
            const p = chain[i];
            chain.push(c.compute((c) => c.val(p) + c.val(k)));
        }
        top = chain[600];
        const seen = [];
        c.effect((c) => {
            const err = c.rejected(top);
            seen.push(err !== null ? isCycle(err) : c.val(top));
        });
        c.set(gate, true);
        expect([isCycle(c0.get()), isCycle(chain[300].get())]).toEqual([true, true]);
        c.set(gate, false);
        expect([c0.get(), chain[300].get(), top.get()]).toEqual([1, 301, 601]);
        c.set(k, 2);
        expect(seen).toEqual([601, true, 601, 1202]);
    });
});

describe("runaway effects", () => {
    test("an effect that always writes what it reads fails with a Cycle detected PANIC, and the graph still works", () => {
        const s = signal(0);
        const err = thrown(() => {
            c.effect((c) => { c.set(s, c.val(s) + 1); });
        });
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        const t = signal(0);
        const log = [];
        c.effect((c) => { log.push(c.val(t)); });
        c.set(t, 1);
        expect(log).toEqual([0, 1]);
    });

    test("two effects ping-ponging writes end in Cycle detected, and other effects keep working", () => {
        const x = signal(0), y = signal(0), z = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(x);
                if (v > 0) {
                    c.set(y, v + 1);
                }
            });
            c.effect((c) => {
                const v = c.val(y);
                if (v > 0) {
                    c.set(x, v + 1);
                }
            });
            c.effect((c) => { log.push(c.val(z)); });
        });
        const err = thrown(() => c.set(x, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        c.set(z, 1);
        c.set(z, 2);
        expect(log).toEqual([0, 1, 2]);
    });
});

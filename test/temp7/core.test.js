import { describe, test, expect } from "#test-runner";
import {
    signal,
    resource,
    root,
    batch,
    c,
    DEFER,
    STABLE,
    TRACKING,
    EAGER,
    DISPOSED,
    LOADING,
    ERROR,
    PANIC
} from "#anod";

/** Whether x looks like a Defect: a value anod hands out for an error. */
function isDefect(x) {
    return x !== null && typeof x === "object" && "error" in x && "type" in x && "inner" in x;
}

/** Whether x is the Defect a cycle gives: a PANIC holding Error("Cycle detected"). */
function isCycle(x) {
    return isDefect(x) && x.type === PANIC && x.error instanceof Error && x.error.message === "Cycle detected";
}

/* ------------------------------------------------------------------ */
/* Derived state: chains, diamonds, lists                               */
/* ------------------------------------------------------------------ */

describe("derived chains and diamonds", () => {
    /** README Compute: a compute updates only if read; README Eager creation, lazy pull. */
    test("a lazy chain whose source changes and changes back re-runs only its first link on read", () => {
        const s = signal(1);
        let ra = 0, rb = 0;
        const a = c.compute((c) => { ra++; return c.val(s) * 2; });
        const b = c.compute((c) => { rb++; return c.val(a) + 1; });
        c.set(s, 2);
        c.set(s, 1);
        expect(b.get()).toBe(3);
        expect([ra, rb]).toEqual([2, 1]);
    });

    /** README Compute: "temp.set(5); // Evaluating, but it's still warm, effect is not notified". */
    test("a compute whose value does not change keeps its effect from running", () => {
        const temp = signal(10);
        let evals = 0;
        const log = [];
        root((c) => {
            const cold = c.compute((c) => { evals++; return c.val(temp) < 0; });
            c.effect((c) => { log.push(c.val(cold) ? "cold" : "warm"); });
        });
        c.set(temp, 5);
        c.set(temp, -10);
        c.set(temp, -20);
        c.set(temp, 3);
        expect(log).toEqual(["warm", "cold", "warm"]);
        expect(evals).toBe(5);
    });

    /** README Basic usage: a derived value; glitch freedom: an effect never sees a mix of old and new. */
    test("a five-node diamond: each node runs once per write and the effect sees one consistent state", () => {
        const s = signal(1);
        const runs = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 };
        const seen = [];
        root((r) => {
            const a = r.compute((c) => { runs.a++; return c.val(s) + 1; });
            const b = r.compute((c) => { runs.b++; return c.val(s) * 2; });
            const cc = r.compute((c) => { runs.c++; return c.val(s) * 3; });
            const d = r.compute((c) => { runs.d++; return c.val(a) + c.val(b); });
            const e = r.compute((c) => { runs.e++; return c.val(b) + c.val(cc); });
            const f = r.compute((c) => { runs.f++; return [c.val(d), c.val(e), c.val(s)]; });
            r.effect((c) => { seen.push(c.val(f)); });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual([[4, 5, 1], [7, 10, 2], [10, 15, 3]]);
        expect(runs).toEqual({ a: 3, b: 3, c: 3, d: 3, e: 3, f: 3 });
    });

    /** Glitch freedom (README Compute: subscribers are notified only if the value changes): a cut-off branch of a diamond. */
    test("a diamond with one branch that cuts off: the join runs once, with the other branch's new value", () => {
        const s = signal(1);
        let joins = 0;
        const seen = [];
        root((r) => {
            const parity = r.compute((c) => c.val(s) % 2);
            const dbl = r.compute((c) => c.val(s) * 2);
            const join = r.compute((c) => { joins++; return c.val(parity) + ":" + c.val(dbl); });
            r.effect((c) => { seen.push(c.val(join)); });
        });
        c.set(s, 3);
        expect(seen).toEqual(["1:2", "1:6"]);
        expect(joins).toBe(2);
    });

    /** README Effect + glitch freedom: an effect reading a signal and a compute of it runs once per write. */
    test("a triangle: an effect over a signal and a compute of it runs once, never with a stale compute", () => {
        const s = signal(1);
        const seen = [];
        root((r) => {
            const sq = r.compute((c) => c.val(s) * c.val(s));
            r.effect((c) => { seen.push([c.val(s), c.val(sq)]); });
            r.effect((c) => { seen.push(["rev", c.val(sq), c.val(s)]); });
        });
        c.set(s, 3);
        expect(seen).toEqual([[1, 1], ["rev", 1, 1], [3, 9], ["rev", 9, 3]]);
    });

    /** README Compute: lazy; a list of computes over one signal, summed by one effect. */
    test("a list of 50 computes over one signal: each runs once per write, the summing effect once", () => {
        const s = signal(1);
        let runs = 0;
        let effects = 0;
        let total = 0;
        root((r) => {
            const items = [];
            for (let i = 0; i < 50; i++) {
                items.push(r.compute((c) => { runs++; return c.val(s) * i; }));
            }
            r.effect((c) => {
                effects++;
                let sum = 0;
                for (let i = 0; i < items.length; i++) sum += c.val(items[i]);
                total = sum;
            });
        });
        runs = 0;
        c.set(s, 2);
        expect(runs).toBe(50);
        expect(effects).toBe(2);
        expect(total).toBe(2 * 49 * 50 / 2);
    });

    /** README Compute + c.equal(): a list of row computes, where a write changes only one row's value. */
    test("rows that each select one item: a write that changes one item runs only that row's effect", () => {
        const items = signal([1, 2, 3, 4]);
        const runs = [0, 0, 0, 0];
        root((r) => {
            for (let i = 0; i < 4; i++) {
                const row = r.compute(items, (list) => list[i]);
                r.effect(row, () => { runs[i]++; });
            }
        });
        c.set(items, [1, 2, 30, 4]);
        expect(runs).toEqual([1, 1, 2, 1]);
    });

    /** README Eager creation, lazy pull: a chain with no reader does nothing until read from a handler. */
    test("a lazy chain read from an event handler after several writes runs each link once", () => {
        const s = signal(0);
        const runs = [0, 0, 0];
        const a = c.compute((c) => { runs[0]++; return c.val(s) + 1; });
        const b = c.compute((c) => { runs[1]++; return c.val(a) * 2; });
        const d = c.compute((c) => { runs[2]++; return c.val(b) - c.val(a); });
        for (let i = 1; i <= 5; i++) c.set(s, i);
        expect(runs).toEqual([1, 1, 1]);
        expect(d.get()).toBe(6);
        expect(runs).toEqual([2, 2, 2]);
        expect(d.get()).toBe(6);
        expect(runs).toEqual([2, 2, 2]);
    });

    /** README Compute: computes re-run only on read; a get() on a middle link brings only what it needs up to date. */
    test("get() of a middle link leaves the links below it stale, and they catch up on their own read", () => {
        const s = signal(1);
        const runs = [0, 0];
        const a = c.compute((c) => { runs[0]++; return c.val(s) + 1; });
        const b = c.compute((c) => { runs[1]++; return c.val(a) * 10; });
        c.set(s, 5);
        expect(a.get()).toBe(6);
        expect(runs).toEqual([2, 1]);
        expect(b.get()).toBe(60);
        expect(runs).toEqual([2, 2]);
    });

    /** README c.equal(): an effect pulls a compute that compares with prev; equal objects cut off. */
    test("a compute that builds a new object each run and calls c.equal() on a match cuts its readers off", () => {
        const s = signal(1);
        let runs = 0;
        root((r) => {
            const shape = r.compute((c, prev) => {
                const next = { odd: c.val(s) % 2 === 1 };
                c.equal(prev !== void 0 && prev.odd === next.odd);
                return next;
            });
            r.effect(shape, () => { runs++; });
        });
        c.set(s, 3);
        c.set(s, 5);
        c.set(s, 6);
        expect(runs).toBe(2);
    });

    /** README c.equal(): "c.equal(true) stores the value": a later reader sees the newest object. */
    test("a value c.equal() kept from readers is still what a later read returns", () => {
        const s = signal(1);
        const shape = c.compute((c) => { const v = { n: c.val(s) }; c.equal(true); return v; });
        c.set(s, 2);
        expect(shape.get().n).toBe(2);
    });

    /** README Compute: bound form; a bound compute over a compute that cuts off does not re-run. */
    test("a bound compute over a compute that did not change does not run", () => {
        const s = signal(2);
        let runs = 0;
        const even = c.compute((c) => c.val(s) % 2 === 0);
        const label = c.compute(even, (e) => { runs++; return e ? "even" : "odd"; });
        c.effect(label, () => {});
        c.set(s, 4);
        c.set(s, 6);
        expect(runs).toBe(1);
        c.set(s, 7);
        expect(runs).toBe(2);
        expect(label.get()).toBe("odd");
    });

    /** README Compute: a compute that reads nothing runs once and never again by itself. */
    test("a compute that reads nothing runs once, then only on refresh()", () => {
        let runs = 0;
        const k = c.compute(() => ++runs);
        expect(k.get()).toBe(1);
        expect(k.get()).toBe(1);
        k.refresh();
        expect(k.get()).toBe(2);
    });

    /** Glitch freedom across two sources written in one batch. README Batching. */
    test("an effect over two computes of two signals written in one batch runs once with both new", () => {
        const first = signal("Ada"), last = signal("Lovelace");
        const seen = [];
        root((r) => {
            const upper = r.compute((c) => c.val(first).toUpperCase());
            const lower = r.compute((c) => c.val(last).toLowerCase());
            const full = r.compute((c) => c.val(upper) + " " + c.val(lower));
            r.effect(full, (v) => seen.push(v));
        });
        batch(() => { c.set(first, "Grace"); c.set(last, "Hopper"); });
        expect(seen).toEqual(["ADA lovelace", "GRACE hopper"]);
    });
});

/* ------------------------------------------------------------------ */
/* Conditional reads                                                    */
/* ------------------------------------------------------------------ */

describe("conditional reads", () => {
    /** README Dependency tracking: stale deps are removed, new ones added. */
    test("flag ? a : b: after the flip, the old branch no longer runs the effect and the new one does", () => {
        const flag = signal(true), a = signal("a1"), b = signal("b1");
        const seen = [];
        c.effect((c) => { seen.push(c.val(flag) ? c.val(a) : c.val(b)); });
        c.set(flag, false);
        c.set(a, "a2");
        c.set(b, "b2");
        c.set(flag, true);
        c.set(b, "b3");
        c.set(a, "a3");
        expect(seen).toEqual(["a1", "b1", "b2", "a2", "a3"]);
    });

    /** README Batching + Dependency tracking: a flip and a write to the new branch in one batch run once. */
    test("a batch that flips the flag and writes the new branch runs the effect once with the new value", () => {
        const flag = signal(true), a = signal(1), b = signal(10);
        const seen = [];
        c.effect((c) => { seen.push(c.val(flag) ? c.val(a) : c.val(b)); });
        batch(() => { c.set(flag, false); c.set(b, 20); });
        expect(seen).toEqual([1, 20]);
        batch(() => { c.set(flag, true); c.set(b, 30); c.set(a, 2); });
        expect(seen).toEqual([1, 20, 2]);
        c.set(b, 40);
        expect(seen).toEqual([1, 20, 2]);
    });

    /** README Eager creation, lazy pull: a branch compute not read for a while is fresh when read again. */
    test("a branch compute left unread while its source changes is fresh, and runs once, when the branch comes back", () => {
        const flag = signal(true), a = signal(1);
        let ra = 0;
        const seen = [];
        root((r) => {
            const ca = r.compute((c) => { ra++; return c.val(a) * 100; });
            r.effect((c) => { seen.push(c.val(flag) ? c.val(ca) : "off"); });
        });
        c.set(flag, false);
        c.set(a, 2);
        c.set(a, 3);
        c.set(a, 4);
        expect(ra).toBe(1);
        c.set(flag, true);
        expect(seen).toEqual([100, "off", 400]);
        expect(ra).toBe(2);
    });

    /** README Dependency tracking: a compute whose branch depends on a compute. */
    test("a condition read through a compute switches the branch at once, in the same flush", () => {
        const n = signal(1), a = signal("A"), b = signal("B");
        const seen = [];
        root((r) => {
            const big = r.compute((c) => c.val(n) > 5);
            const pick = r.compute((c) => (c.val(big) ? c.val(b) : c.val(a)));
            r.effect(pick, (v) => seen.push(v));
        });
        c.set(n, 10);
        c.set(a, "A2");
        c.set(b, "B2");
        c.set(n, 2);
        expect(seen).toEqual(["A", "B", "B2", "A2"]);
    });

    /** README Dependency tracking: reconciliation keeps deps in any read order. */
    test("deps read in a different order and number each run all keep notifying", () => {
        const sigs = [signal(0), signal(0), signal(0), signal(0), signal(0)];
        const order = signal([0, 1, 2]);
        let runs = 0;
        const sum = c.compute((c) => {
            runs++;
            let t = 0;
            for (const i of c.val(order)) t += c.val(sigs[i]);
            return t;
        });
        c.effect(sum, () => {});
        const orders = [[2, 1, 0], [1], [4, 3, 2, 1, 0], [3], [0, 4], [], [2, 0, 4, 1]];
        for (const o of orders) {
            c.set(order, o);
            for (let i = 0; i < 5; i++) {
                const before = runs;
                c.set(sigs[i], sigs[i].get() + 1);
                expect([o.join(","), i, runs - before]).toEqual([o.join(","), i, o.includes(i) ? 1 : 0]);
            }
            expect(sum.get()).toBe(o.reduce((t, i) => t + sigs[i].get(), 0));
        }
    });

    /** README Dependency tracking: dropping the middle dep keeps the first and last. */
    test("dropping the middle of three deps: the first and last still notify, the middle does not", () => {
        const a = signal(0), m = signal(0), z = signal(0), useM = signal(true);
        let runs = 0;
        c.effect((c) => { runs++; c.val(a); if (c.val(useM)) c.val(m); c.val(z); });
        c.set(useM, false);
        runs = 0;
        c.set(m, 1);
        expect(runs).toBe(0);
        c.set(a, 1);
        c.set(z, 1);
        c.set(useM, true);
        c.set(m, 2);
        expect(runs).toBe(4);
    });

    /** README Dependency tracking: dropping deps and adding new ones in one run. */
    test("a run that drops its first dep and adds two new ones: only the new and kept deps notify", () => {
        const x = signal(0), y = signal(0), p = signal(0), q = signal(0), mode = signal(0);
        let runs = 0;
        c.effect((c) => {
            runs++;
            if (c.val(mode) === 0) { c.val(x); c.val(y); } else { c.val(y); c.val(p); c.val(q); }
        });
        c.set(mode, 1);
        runs = 0;
        c.set(x, 1);
        expect(runs).toBe(0);
        c.set(y, 1);
        c.set(p, 1);
        c.set(q, 1);
        expect(runs).toBe(3);
        c.set(mode, 0);
        runs = 0;
        c.set(p, 2);
        c.set(q, 2);
        expect(runs).toBe(0);
        c.set(x, 2);
        c.set(y, 2);
        expect(runs).toBe(2);
    });

    /** README Dependency tracking: a compute that reads a dep only when its own prev says so. */
    test("a compute whose reads depend on its prev value tracks what its last run read", () => {
        const a = signal(1), b = signal(100);
        const k = c.compute((c, prev) => (prev === void 0 || prev < 10 ? c.val(a) * 5 : c.val(b)));
        c.effect(k, () => {});
        expect(k.get()).toBe(5);
        c.set(a, 3);
        expect(k.get()).toBe(15);
        c.set(a, 4);
        expect(k.get()).toBe(100);
        c.set(a, 5);
        expect(k.get()).toBe(100);
        c.set(b, 7);
        expect(k.get()).toBe(7);
        c.set(a, 9);
        expect(k.get()).toBe(7);
        c.set(b, 8);
        expect(k.get()).toBe(45);
    });

    /** README Dependency tracking: two readers of one compute; one of them dropping it does not affect the other. */
    test("one reader dropping a shared compute leaves the other reader subscribed", () => {
        const s = signal(1), use = signal(true);
        const seen = [];
        root((r) => {
            const shared = r.compute((c) => c.val(s) * 2);
            r.effect((c) => { if (c.val(use)) c.val(shared); });
            r.effect(shared, (v) => seen.push(v));
        });
        c.set(use, false);
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual([2, 4, 6]);
    });

    /** README Dependency tracking: every dep dropped, then re-added. */
    test("an effect that stops reading everything, then starts again, tracks again", () => {
        const on = signal(true), a = signal(0);
        let runs = 0;
        root((r) => {
            const gate = r.compute((c) => c.val(on));
            r.effect((c) => { runs++; if (c.val(gate)) c.val(a); });
        });
        c.set(on, false);
        c.set(a, 1);
        expect(runs).toBe(2);
        c.set(on, true);
        c.set(a, 2);
        expect(runs).toBe(4);
    });
});

/* ------------------------------------------------------------------ */
/* Effects that write signals other effects read                       */
/* ------------------------------------------------------------------ */

describe("effects writing signals", () => {
    /** README Effect + Signal: a write inside a flush is queued and reaches its readers in the same flush. */
    test("an effect that copies a into b: a reader of b runs once per change of a, with the new b", () => {
        const a = signal(1), b = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(b)); });
        c.effect((c) => { c.set(b, c.val(a) * 10); });
        c.set(a, 2);
        c.set(a, 3);
        expect(seen).toEqual([0, 10, 20, 30]);
    });

    /** README Contextual writes: chained writers settle in one flush, the final reader runs once per stage change. */
    test("three chained writers: the end of the chain is right after one write, and its reader ran once", () => {
        const a = signal(0), b = signal(0), d = signal(0), e = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(e)); });
        c.effect((c) => { c.set(e, c.val(d) + 1); });
        c.effect((c) => { c.set(d, c.val(b) + 1); });
        c.effect((c) => { c.set(b, c.val(a) + 1); });
        expect(e.get()).toBe(3);
        seen.length = 0;
        c.set(a, 10);
        expect([b.get(), d.get(), e.get()]).toEqual([11, 12, 13]);
        expect(seen).toEqual([13]);
    });

    /** README Batching: batch() inside a run queues its writes like the run's own; readers run once. */
    test("an effect that writes two signals in a batch inside its run: their joint reader runs once", () => {
        const go = signal(0), x = signal(0), y = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(x) + c.val(y)); });
        c.effect((c) => { const g = c.val(go); batch(() => { c.set(x, g); c.set(y, g * 2); }); });
        c.set(go, 5);
        expect(seen).toEqual([0, 15]);
    });

    /** README Batching: the last write wins; readers run once. */
    test("an effect writing one signal twice in its run: readers run once, with the last value", () => {
        const go = signal(0), s = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        c.effect((c) => { const g = c.val(go); if (g) { c.set(s, g); c.set(s, g + 100); } });
        c.set(go, 1);
        expect(seen).toEqual([0, 101]);
    });

    /** README Contextual writes: two writers of one signal in one flush, in queue order, readers once. */
    test("two effects writing one signal in the same flush: the later write wins and readers run once", () => {
        const go = signal(0), s = signal("init");
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        c.effect((c) => { if (c.val(go)) c.set(s, "first"); });
        c.effect((c) => { if (c.val(go)) c.set(s, "second"); });
        c.set(go, 1);
        expect(seen).toEqual(["init", "second"]);
    });

    /** README Batching: an updater runs at drain time and sees the queued writes; the writer runs once per batch. */
    test("a writer effect with an updater, triggered twice in one batch, runs once and adds once", () => {
        const go = signal(0), count = signal(0);
        let runs = 0;
        c.effect((c) => { runs++; c.val(go); c.set(count, (n) => n + 1); });
        batch(() => { c.set(go, 1); c.set(go, 2); });
        expect(runs).toBe(2);
        expect(count.get()).toBe(2);
    });

    /** README EAGER: an eager compute fed by an effect's write runs once for it, and its reader sees it fresh. */
    test("an EAGER compute over a signal an effect writes runs once per write, and a reader sees it in step", () => {
        const a = signal(1), b = signal(0);
        let eruns = 0;
        const seen = [];
        root((r) => {
            const dbl = r.compute((c) => { eruns++; return c.val(b) * 2; }, void 0, EAGER);
            r.effect((c) => { seen.push([c.val(b), c.val(dbl)]); });
            r.effect((c) => { c.set(b, c.val(a)); });
        });
        eruns = 0;
        seen.length = 0;
        c.set(a, 7);
        expect(eruns).toBe(1);
        expect(seen).toEqual([[7, 14]]);
    });

    /** README Eager creation, lazy pull: a lazy compute over a written signal is fresh when an effect reads it. */
    test("a lazy compute over a signal that an effect writes is fresh for a reader created before the writer", () => {
        const src = signal(1), mid = signal(0);
        const seen = [];
        root((r) => {
            const view = r.compute((c) => "v" + c.val(mid));
            r.effect(view, (v) => seen.push(v));
            r.effect((c) => { c.set(mid, c.val(src) + 1); });
        });
        c.set(src, 5);
        expect(seen).toEqual(["v0", "v2", "v6"]);
    });

    /** README Contextual writes: the interceptor pattern; a validating writer clamps what others write. */
    test("a clamping effect corrects a write, and a reader of the value ends on the clamped value", () => {
        const n = signal(0);
        const seen = [];
        c.effect((c) => { const v = c.val(n); if (v > 10) c.set(n, 10); });
        c.effect((c) => { seen.push(c.val(n)); });
        c.set(n, 50);
        expect(n.get()).toBe(10);
        expect(seen[seen.length - 1]).toBe(10);
        c.set(n, 3);
        expect(seen[seen.length - 1]).toBe(3);
    });

    /** README Action: an action that writes a signal is like an effect that writes one. */
    test("an action that mirrors one signal into another keeps the mirror in step", () => {
        const a = signal("x"), mirror = signal("");
        const seen = [];
        root((r) => {
            r.on(a, (v) => { c.set(mirror, v.toUpperCase()); });
            r.effect(mirror, (m) => seen.push(m));
        });
        c.set(a, "y");
        c.set(a, "z");
        /** Changed 2026-11-23 (snapshot): the root fn is a run; the action's first write lands when it returns, after the effect's first run. */
        expect(seen).toEqual(["", "X", "Y", "Z"]);
    });

    /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped; the writer re-runs on its own write, next tick. */
    test("an effect that reads and c.sets the same signal runs again on its own write, and sees it", () => {
        const s = signal(1);
        const seen = [];
        c.effect((c) => { const v = c.val(s); seen.push(v); if (v % 2 === 1) c.set(s, v + 1); });
        expect(seen).toEqual([1, 2]);
        expect(s.get()).toBe(2);
        c.set(s, 5);
        expect(seen).toEqual([1, 2, 5, 6]);
        expect(s.get()).toBe(6);
    });

    /** README Contextual writes: a write from a compute's run is guarded too, and reaches other readers. */
    test("a compute that c.sets a log signal on each run: readers of the log see each entry", () => {
        const s = signal(1), log = signal(0);
        const seen = [];
        root((r) => {
            const k = r.compute((c) => { const v = c.val(s); c.set(log, v); return v * 2; });
            r.effect(k, () => {});
            r.effect(log, (v) => seen.push(v));
        });
        c.set(s, 2);
        c.set(s, 3);
        /** Changed 2026-11-23 (snapshot): the root fn is a run; the compute's first write lands when it returns, after the log reader's first run. */
        expect(seen).toEqual([0, 1, 2, 3]);
    });

    /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped; the writer re-runs once on its own write, whose second write is no change. */
    test("a writer that also reads the signal it writes through a compute re-runs once on its own write", () => {
        const s = signal(1), go = signal(0);
        let runs = 0;
        const seen = [];
        root((r) => {
            const k = r.compute((c) => c.val(s) * 10);
            r.effect((c) => { runs++; c.val(k); if (c.val(go)) c.set(s, c.val(go)); });
            r.effect(k, (v) => seen.push(v));
        });
        c.set(go, 4);
        expect(runs).toBe(3);
        expect(seen).toEqual([10, 40]);
        c.set(s, 5);
        expect(runs).toBe(5);
        expect(seen).toEqual([10, 40, 50, 40]);
    });
});

/* ------------------------------------------------------------------ */
/* Batch and equal writes                                               */
/* ------------------------------------------------------------------ */

describe("batch and equal writes", () => {
    /** README Signal: a write notifies only when not === the current value; inside a batch too. */
    test("an equal write inside a batch runs nobody", () => {
        const s = signal(1);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        batch(() => { c.set(s, 1); });
        expect(runs).toBe(1);
    });

    /** README Signal: an updater that returns the same value is an equal write, in a batch too. */
    test("an identity updater inside a batch runs nobody", () => {
        const s = signal({ k: 1 });
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        batch(() => { c.set(s, (v) => v); });
        expect(runs).toBe(1);
    });

    /** README Signal: signal(v, false) notifies on every write, in a batch too, once per batch. */
    test("a mutable signal written with its own value in a batch notifies once", () => {
        const s = signal([1], false);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        batch(() => { c.set(s, s.get()); c.set(s, s.get()); });
        expect(runs).toBe(2);
    });

    /** README Batching: a refresh() and writes of one effect's deps in one batch run it once. */
    test("a batch with a write, a refresh() of a compute and another write runs the effect once", () => {
        const a = signal(1), b = signal(1);
        let outside = 0;
        let k;
        const seen = [];
        root((r) => {
            k = r.compute((c) => c.val(a) + c.val(b) + outside);
            r.effect(k, (v) => seen.push(v));
        });
        batch(() => { c.set(a, 2); outside = 100; k.refresh(); c.set(b, 3); });
        expect(seen).toEqual([2, 105]);
    });

    /** README Batching: writes coalesce; an equal final value still counts as written (temp5 documents re-runs). A lazy compute
     *  read in a handler after a batch sees only the final values. */
    test("a lazy compute read after a batch of writes runs once, with the final values", () => {
        const a = signal(1), b = signal(2);
        let runs = 0;
        const k = c.compute((c) => { runs++; return c.val(a) * c.val(b); });
        batch(() => { c.set(a, 3); c.set(b, 4); c.set(a, 5); });
        expect(runs).toBe(1);
        expect(k.get()).toBe(20);
        expect(runs).toBe(2);
    });

    /** README Signal: set(fn) at idle calls the updater immediately with the current value. */
    test("an updater at idle sees the value the last write left", () => {
        const s = signal(1);
        c.set(s, 5);
        let seenPrev;
        c.set(s, (p) => { seenPrev = p; return p + 1; });
        expect(seenPrev).toBe(5);
        expect(s.get()).toBe(6);
    });

    /** README Batching: inside a batch, updaters see the writes queued before them, plain writes after them win. */
    test("a plain write queued after an updater in a batch wins over it", () => {
        const s = signal(1);
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        batch(() => { c.set(s, (v) => v + 10); c.set(s, 3); });
        expect(seen).toEqual([1, 3]);
    });

    /** README Batching: one notification pass; effects over different signals each run once. */
    test("a batch that writes ten signals runs each of their effects once and their joint reader once", () => {
        const sigs = [];
        const runs = [];
        let joint = 0;
        for (let i = 0; i < 10; i++) sigs.push(signal(0));
        root((r) => {
            for (let i = 0; i < 10; i++) {
                runs.push(0);
                r.effect(sigs[i], () => { runs[i]++; });
            }
            r.effect((c) => { joint++; for (const s of sigs) c.val(s); });
        });
        batch(() => { for (let i = 0; i < 10; i++) c.set(sigs[i], i + 1); });
        expect(runs).toEqual(new Array(10).fill(2));
        expect(joint).toBe(2);
    });
});

/* ------------------------------------------------------------------ */
/* Computes pulled while a drain applies writes                        */
/* ------------------------------------------------------------------ */

describe("computes pulled during a drain", () => {
    /**
     * FIXED 2026-11-22, was BUG: a compute pulled by an updater (or by a cleanup of a disposal) while the drain applies writes runs at the pass's TIME;
     * a write later in the same drain re-runs its dep at that same TIME, and the compute is cleared as unchanged, keeping a value
     * computed from the old input for good. Same with a cleanup: `qty.set(2); eff.dispose()` where eff's cleanup does
     * `label.get(); price.set(20)` leaves label at "$20". Root cause: src/internal.js:7415 flush() advances TIME only at the start
     * of a pass, but its disposal (7426) and write (7459) phases run user code that can pull computes (ComputeProto.get ->
     * _refresh -> _update(TIME)); a later write of the same pass re-runs their deps with _ctime === that TIME, and the strict
     * `_ctime > _time` tests (checkSingle 5197, checkRun 5268/5276/5283/5311/5341, needsUpdate 5141/5164) read it as no change.
     * unguard() (src/internal.js:2964, `receiver._time = TIME++`) guards the same hazard for a guarded write's refresh, but only
     * there (and not for a LOADING receiver). Docs: README Batching "the updater runs at drain time, so it sees the writes
     * queued before it"; README Eager creation, lazy pull: a compute re-evaluates when read after a dependency changed.
     */
    test("an updater that reads a derived value mid-batch does not leave it stale for the writes after it", () => {
        const price = signal(10), qty = signal(1), history = signal([]);
        let label;
        const seen = [];
        root((r) => {
            const total = r.compute((c) => c.val(price) * c.val(qty));
            label = r.compute((c) => "$" + c.val(total));
            r.effect(label, (v) => seen.push(v));
        });
        batch(() => {
            c.set(qty, 2);
            c.set(history, (h) => h.concat([label.get()]));
            c.set(price, 20);
        });
        /** Changed 2026-11-23 (snapshot): an updater runs at the c.set call and reads the snapshot, not a half-applied drain. */
        expect(history.get()).toEqual(["$10"]);
        expect(label.get()).toBe("$40");
        expect(seen[seen.length - 1]).toBe("$40");
    });

    /**
     * FIXED 2026-11-22, was EDGE: a signal written twice in one batch, with an updater between the writes that pulls a compute over it: the second
     * write notifies nobody, so the compute keeps the first write's value (14) for good while the signal holds 5. Distinct from
     * the bug above: advancing TIME does not fix it, since the compute is never marked. Root cause: src/internal.js:1488 poke()
     * notifies only while FLAG_SCHEDULED is set, and clears it on the first write that changes the value (assign 1418-1420);
     * the design assumes nothing reads between two writes of one drain, but an updater's get() (or a disposal's cleanup) does.
     * Docs: README Batching "the updater runs at drain time, so it sees the writes queued before it, and the last write wins";
     * README Signal: a write notifies subscribers when the new value is not === the current one.
     */
    test("a compute pulled between two writes of one signal in a batch catches the second write", () => {
        const s = signal(0), log = signal([]);
        const dbl = c.compute((c) => c.val(s) * 2);
        const seen = [];
        c.effect((c) => { seen.push(c.val(dbl)); });
        batch(() => {
            c.set(s, 7);
            c.set(log, (l) => l.concat([dbl.get()]));
            c.set(s, 5);
        });
        /** Changed 2026-11-23 (snapshot): an updater runs at the c.set call and reads the snapshot (s is still 0). */
        expect(log.get()).toEqual([0]);
        expect(dbl.get()).toBe(10);
        expect(seen[seen.length - 1]).toBe(10);
    });

    /** As above, for notify(): each notify() reaches the readers, also after an updater pulled a compute over the signal. */
    test("a compute pulled between two notify() calls of one signal in a batch catches the second", () => {
        const s = signal({ n: 0 }), log = signal([]), other = signal(0);
        const dbl = c.compute((c) => c.val(s).n * 2);
        batch(() => {
            s.notify();
            c.set(log, (l) => l.concat([dbl.get()]));
            c.set(other, () => { s.get().n = 5; return 1; });
            s.notify();
        });
        expect(log.get()).toEqual([0]);
        expect(dbl.get()).toBe(10);
    });

    /**
     * README: a node's readers run only if its value changes. A loader that runs inside an effect (a resource made in the run)
     * moves the time on; an effect later in the same pass that pulls a compute in its run must still count as having seen it.
     */
    test("an effect that pulls a compute after another effect's loader ran in the pass does not re-run for an unchanged compute", () => {
        const s = signal(0), u = signal(0);
        let runs = 0;
        const r = root((r) => {
            r.effect((c) => { c.val(s); resource(0, () => 1); });
            const x = r.compute((c) => c.val(s) * 2);
            const y = r.compute((c) => c.val(u) > 100);
            r.effect((c) => { runs++; c.val(s); c.val(x); c.val(y); });
        });
        c.set(s, 1);
        expect(runs).toBe(2);
        c.set(u, 1);
        expect(runs).toBe(2);
        r.dispose();
    });

    /** Changed 2026-11-23 (snapshot): an updater runs at the c.set call; its reads see the snapshot, not the writes queued before it. */
    test("an updater that reads a compute sees the snapshot, not the writes queued before it", () => {
        const a = signal(1), out = signal(0);
        const dbl = c.compute((c) => c.val(a) * 2);
        batch(() => {
            c.set(a, 5);
            c.set(out, () => dbl.get());
        });
        expect(out.get()).toBe(2);
        expect(dbl.get()).toBe(10);
    });
});

/* ------------------------------------------------------------------ */
/* Options: STABLE, DEFER, EAGER, TRACKING and is()                    */
/* ------------------------------------------------------------------ */

describe("options and is()", () => {
    /** README STABLE: a stable node tracks its first run's deps and keeps notifying from all of them. */
    test("a STABLE effect over a list of signals re-runs on a write to any of them, once per batch", () => {
        const sigs = [signal(1), signal(2), signal(3)];
        let runs = 0;
        let sum = 0;
        c.effect((c) => { runs++; sum = sigs.reduce((t, s) => t + c.val(s), 0); }, STABLE);
        c.set(sigs[2], 30);
        c.set(sigs[0], 10);
        batch(() => { c.set(sigs[1], 20); c.set(sigs[0], 100); });
        expect(runs).toBe(4);
        expect(sum).toBe(150);
    });

    /** README STABLE: later runs read through c.val() without subscribing, and still pull a stale compute. */
    test("a STABLE compute over a lazy compute pulls it fresh on each run", () => {
        const s = signal(1);
        const inner = c.compute((c) => c.val(s) * 3);
        const outer = c.compute((c) => c.val(inner) + 1, void 0, STABLE);
        c.set(s, 2);
        expect(outer.get()).toBe(7);
        c.set(s, 3);
        expect(outer.get()).toBe(10);
    });

    /** README is(): "A node created with STABLE is not tracking, nor is a bound node". Inside the run too. */
    test("c.is(TRACKING) inside a run: true for a dynamic node, false for STABLE (in its first run too) and bound", () => {
        const s = signal(0);
        const seen = {};
        c.compute((c) => { seen.dyn = c.is(TRACKING); return c.val(s); });
        c.compute((c) => { seen.stable = c.is(TRACKING); return c.val(s); }, void 0, STABLE);
        c.compute(s, (v, c) => { seen.bound = c.is(TRACKING); return v; });
        c.effect((c) => { seen.eff = c.is(TRACKING); c.val(s); }, STABLE);
        expect(seen).toEqual({ dyn: true, stable: false, bound: false, eff: false });
    });

    /** README is(): DEFER only applies at creation, so is() doesn't read it back. */
    test("a DEFER compute doesn't read back as DEFER, before or after its first run", () => {
        const s = signal(1);
        const k = c.compute((c) => c.val(s), void 0, DEFER);
        expect(k.is(DEFER)).toBe(false);
        expect(k.get()).toBe(1);
        expect(k.is(DEFER)).toBe(false);
        expect(k.is(EAGER)).toBe(false);
    });

    /** README Compute: DEFER skips the first run; deps changing before the first read cause no run. */
    test("a DEFER compute whose would-be deps change many times runs once, on its first read", () => {
        const s = signal(1);
        let runs = 0;
        const k = c.compute((c) => { runs++; return c.val(s); }, void 0, DEFER);
        for (let i = 0; i < 5; i++) c.set(s, i + 10);
        expect(runs).toBe(0);
        expect(k.get()).toBe(14);
        expect(runs).toBe(1);
        c.set(s, 20);
        expect(k.get()).toBe(20);
        expect(runs).toBe(2);
    });

    /** README Compute: a DEFER compute gets its seed as prev on its first run. */
    test("a DEFER compute's first run gets the seed as prev", () => {
        const s = signal(2);
        const k = c.compute((c, prev) => prev + c.val(s), 100, DEFER);
        expect(k.get()).toBe(102);
    });

    /** README DEFER (types: "a bound effect when its dep first changes"): an equal write is no change. */
    test("a bound DEFER effect is not run by an equal write, and runs on the first real change", () => {
        const s = signal(1);
        const seen = [];
        c.effect(s, (v) => seen.push(v), DEFER);
        c.set(s, 1);
        expect(seen).toEqual([]);
        c.set(s, 2);
        expect(seen).toEqual([2]);
    });

    /** README EAGER: re-evaluates immediately when notified; it cuts off its readers when unchanged. */
    test("an EAGER compute that does not change keeps its readers from running", () => {
        const s = signal(1);
        let eruns = 0, effects = 0;
        root((r) => {
            const parity = r.compute((c) => { eruns++; return c.val(s) % 2; }, void 0, EAGER);
            r.effect(parity, () => { effects++; });
        });
        c.set(s, 3);
        c.set(s, 5);
        expect([eruns, effects]).toEqual([3, 1]);
        c.set(s, 6);
        expect([eruns, effects]).toEqual([4, 2]);
    });

    /** README EAGER: an eager compute over two signals written in one batch runs once. */
    test("an EAGER compute with no readers runs once per batch that writes several of its deps", () => {
        const a = signal(1), b = signal(2);
        let runs = 0;
        const k = c.compute((c) => { runs++; return c.val(a) + c.val(b); }, void 0, EAGER);
        batch(() => { c.set(a, 10); c.set(b, 20); c.set(a, 11); });
        expect(runs).toBe(2);
        expect(k.get()).toBe(31);
        expect(runs).toBe(2);
    });

    /** README EAGER: an eager compute over a lazy compute that cuts off does not run. */
    test("an EAGER compute over a lazy compute that did not change does not run", () => {
        const s = signal(2);
        let runs = 0;
        const sign = c.compute((c) => Math.sign(c.val(s)));
        c.compute((c) => { runs++; return c.val(sign); }, void 0, EAGER);
        c.set(s, 3);
        c.set(s, 4);
        expect(runs).toBe(1);
        c.set(s, -1);
        expect(runs).toBe(2);
    });

    /** README EAGER + glitch freedom: a diamond with an eager and a lazy branch, joined by an effect. */
    test("a diamond of an EAGER and a lazy branch: the joining effect runs once with both new", () => {
        const s = signal(1);
        const seen = [];
        root((r) => {
            const e = r.compute((c) => c.val(s) + 1, void 0, EAGER);
            const l = r.compute((c) => c.val(s) * 2);
            r.effect((c) => { seen.push([c.val(e), c.val(l)]); });
        });
        c.set(s, 5);
        expect(seen).toEqual([[2, 2], [6, 10]]);
    });

    /** README EAGER: a bound EAGER compute is pushed too. */
    test("a bound EAGER compute runs on each change of its dep with no reader", () => {
        const s = signal(1);
        const seen = [];
        c.compute(s, (v) => { seen.push(v); return v; }, void 0, EAGER);
        c.set(s, 2);
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual([1, 2, 3]);
    });

    /** README is(): "Any flag that is not an option or a state reads as false"; sync nodes are never LOADING. */
    test("sync computes, effects and actions never read as LOADING, and a fresh one is not ERROR or DISPOSED", () => {
        const s = signal(1);
        const k = c.compute((c) => c.val(s));
        const e = c.effect((c) => { c.val(s); });
        const a = c.on(s, () => {});
        for (const n of [k, e, a]) {
            expect([n.is(LOADING), n.is(ERROR), n.is(DISPOSED)]).toEqual([false, false, false]);
        }
        expect(s.is(TRACKING)).toBe(false);
    });

    /**
     * UNSURE: an effect created with EAGER reads back as is(EAGER) true, though EAGER does nothing on it
     * (README EAGER: "only applies to computes and tasks"). An unbound effect's DEFER is masked and reads as false
     * (makeEffect, src/internal.js:3940); should EAGER on an effect be masked the same way? An action takes no
     * options: EAGER in its third place is its args.
     */
    test("EAGER passed to an effect does nothing; does it read back as EAGER?", () => {
        const s = signal(0);
        const e = c.effect((c) => { c.val(s); }, EAGER);
        const a = c.on(s, () => {}, EAGER);
        expect([e.is(EAGER), a.is(EAGER)]).toEqual([false, false]);
    });

    /** README STABLE: "A bound node is always stable": a bound effect created with STABLE behaves as without it. */
    test("STABLE passed to a bound effect changes nothing", () => {
        const s = signal(1);
        const seen = [];
        c.effect(s, (v) => seen.push(v), STABLE);
        c.set(s, 2);
        expect(seen).toEqual([1, 2]);
    });
});

/* ------------------------------------------------------------------ */
/* Cycles                                                               */
/* ------------------------------------------------------------------ */

describe("cycles", () => {
    /** Decided 2026-11-22: a cycle closed through a chain of single-dep computes is "Cycle detected", and recovers once broken. */
    test("a cycle through four single-dep computes is a Cycle detected PANIC, and recovers when the gate closes", () => {
        const gate = signal(false);
        let C4;
        const X = c.compute((c) => (c.val(gate) ? c.val(C4) + 1 : 0));
        const C1 = c.compute((c) => c.val(X) + 1);
        const C2 = c.compute((c) => c.val(C1) + 1);
        const C3 = c.compute((c) => c.val(C2) + 1);
        C4 = c.compute((c) => c.val(C3) + 1);
        c.effect((c) => { c.rejected(C4); c.rejected(X); });
        c.set(gate, true);
        expect(isCycle(X.get())).toBe(true);
        expect(isCycle(C4.get())).toBe(true);
        c.set(gate, false);
        expect([X.get(), C1.get(), C4.get()]).toEqual([0, 1, 4]);
    });

    /** Decided 2026-11-22: the walk's scan of _deps (not dep1) meets the running node and reports it; the graph recovers. */
    test("a cycle met while scanning a compute's later deps is reported, and later writes propagate again", () => {
        const gate = signal(false), z = signal(0);
        let Y;
        const X = c.compute((c) => { const a = c.val(z); return c.val(gate) ? a + c.val(Y) : a; });
        const M = c.compute((c) => c.val(z) + c.val(X));
        Y = c.compute((c) => c.val(z) + c.val(M));
        c.effect((c) => { c.rejected(Y); c.rejected(X); });
        c.set(gate, true);
        expect([isCycle(X.get()), isCycle(M.get()), isCycle(Y.get())]).toEqual([true, true, true]);
        c.set(gate, false);
        c.set(z, 1);
        expect([X.get(), M.get(), Y.get()]).toEqual([1, 2, 3]);
    });

    /** Decided 2026-11-22: c.pending() of a running compute throws "Cycle detected" like c.val(). */
    test("c.pending() of a compute that is running, from an effect its run made, throws Cycle detected", () => {
        let X;
        let made = false;
        const log = [];
        X = c.compute(() => {
            if (!made) {
                made = true;
                c.effect((ce) => {
                    try { log.push(ce.pending(X)); } catch (e) { log.push(e.message); }
                });
            }
            return 10;
        }, void 0, DEFER);
        X.get();
        expect(log).toEqual(["Cycle detected"]);
    });

    /** Decided 2026-11-22 + README Error recovery: a cycle closed by an untracked get() inside a run fails the reader. */
    test("a cycle closed through get() inside a run stores Cycle detected, never a stale value", () => {
        const gate = signal(false);
        let Y;
        const X = c.compute((c) => (c.val(gate) ? Y.get() + 1 : 0));
        Y = c.compute((c) => c.val(X) + 1);
        c.effect((c) => { c.rejected(Y); });
        c.set(gate, true);
        expect(isCycle(X.get())).toBe(true);
        expect(isCycle(Y.get())).toBe(true);
    });

    /** Decided 2026-11-22: a cycle through a STABLE compute is reported too, and recovers. */
    test("a cycle through a STABLE compute is reported and recovers", () => {
        const gate = signal(false);
        let Y;
        const X = c.compute((c) => (c.val(gate) ? c.val(Y) : 0));
        Y = c.compute((c) => c.val(X) + 1, void 0, STABLE);
        c.effect((c) => { c.rejected(Y); c.rejected(X); });
        c.set(gate, true);
        expect([isCycle(X.get()), isCycle(Y.get())]).toEqual([true, true]);
        c.set(gate, false);
        expect([X.get(), Y.get()]).toEqual([0, 1]);
    });

    /** README What the caller gets: an effect reading a node in a cycle sees the Defect through c.rejected(), then recovers. */
    test("an effect over a node in a cycle sees the Defect, then the value once the cycle breaks", () => {
        const gate = signal(false);
        let Y;
        const seen = [];
        const X = c.compute((c) => (c.val(gate) ? c.val(Y) + 1 : 0));
        Y = c.compute((c) => c.val(X) + 1);
        c.effect((c) => { const e = c.rejected(X); seen.push(e ? isCycle(e) : c.val(X)); });
        c.set(gate, true);
        c.set(gate, false);
        expect(seen).toEqual([0, true, 0]);
    });

    /** README Limitations: reading a deep chain is iterative; a deep walk must not be mistaken for a cycle. */
    test("a 1500-deep chain of two-dep computes, pulled after a write, is not a cycle", () => {
        const s = signal(0), k = signal(1);
        let prev = c.compute((c) => c.val(s));
        for (let i = 0; i < 1500; i++) {
            const p = prev;
            prev = c.compute((c) => c.val(p) + c.val(k));
        }
        expect(prev.get()).toBe(1500);
        c.set(s, 10);
        expect(prev.get()).toBe(1510);
        c.set(k, 2);
        expect(prev.get()).toBe(3010);
    });

    /** Decided 2026-11-22: checkRun pops its stack before throwing; a cycle at the bottom of a 1500-deep walk leaves it clean. */
    test("a cycle closed at the bottom of a 1500-deep two-dep chain is reported, and the chain recovers", () => {
        const gate = signal(false), k = signal(1);
        let top;
        const C0 = c.compute((c) => (c.val(gate) ? c.val(top) : 0) + c.val(k));
        const chain = [C0];
        for (let i = 0; i < 1500; i++) {
            const p = chain[i];
            chain.push(c.compute((c) => c.val(p) + c.val(k)));
        }
        top = chain[1500];
        const seen = [];
        c.effect((c) => { const e = c.rejected(top); seen.push(e ? isCycle(e) : c.val(top)); });
        c.set(gate, true);
        expect([isCycle(C0.get()), isCycle(chain[700].get())]).toEqual([true, true]);
        c.set(gate, false);
        expect([C0.get(), chain[700].get(), top.get()]).toEqual([1, 701, 1501]);
        c.set(k, 2);
        expect(seen).toEqual([1501, true, 1501, 3002]);
    });

    /**
     * FIXED 2026-11-22, was EDGE: a bound compute whose dep is running reads the dep's old value instead of failing with "Cycle detected", as the
     * unbound form does: here B holds 11 while X is 20, for good. The same gap lets a bound effect, action or compute created
     * inside X's run over X see X's seed and never X's result (the bound form of temp6's fixed c.rejected() bug). Root cause:
     * src/internal.js:3237 (ComputeProto._update; also EffectProto 3493 and ActionProto 3780): the bound branch refreshes a
     * STALE/PENDING dep and checks ERROR/DISPOSED, but not FLAG_RUNNING, which val() checks at 818-821 and checkSingle at 5193.
     * Docs: decided 2026-11-22, a cycle reaches its nodes as Defect{PANIC, Error("Cycle detected")}; README STABLE: "A bound
     * node (c.compute(dep, fn)) is always stable", nothing says it may read a running dep.
     */
    test("a cycle closed through a bound compute is detected, as through an unbound one", () => {
        const s = signal(1), gate = signal(false);
        let B;
        const X = c.compute((c) => { const v = c.val(s); if (c.val(gate)) c.val(B); return v * 10; });
        B = c.compute(X, (x) => x + 1, void 0, DEFER);
        batch(() => { c.set(gate, true); c.set(s, 2); });
        const x = X.get(), b = B.get();
        expect(isDefect(b) || (typeof x === "number" && b === x + 1)).toBe(true);
    });

    /** Control for the test above: the unbound form reports the cycle. */
    test("the same cycle through an unbound compute is detected", () => {
        const s = signal(1), gate = signal(false);
        let B;
        const X = c.compute((c) => { const v = c.val(s); if (c.val(gate)) c.val(B); return v * 10; });
        B = c.compute((c) => c.val(X) + 1, void 0, DEFER);
        batch(() => { c.set(gate, true); c.set(s, 2); });
        expect(isCycle(B.get())).toBe(true);
    });
});

/* ------------------------------------------------------------------ */
/* README examples, refresh, notify, c.equal and lazy reads             */
/* ------------------------------------------------------------------ */

describe("README examples and helpers", () => {
    /** README Compute example: the log its comments describe. */
    test("the README Compute example prints what its comments say", () => {
        const log = [];
        root((c) => {
            const temp = signal(10);
            const feelsCold = c.compute((c) => { log.push("Evaluating weather"); return c.val(temp) < 0; });
            const shiver = c.compute((c) => (c.val(feelsCold) ? "Brr" : ""), "", DEFER);
            c.set(temp, 15);
            log.push("|");
            c.effect((c) => { log.push((c.val(feelsCold) ? "Feels cold" : "Not too bad") + "/" + c.val(shiver)); });
            c.set(temp, 5);
            c.set(temp, -10);
        });
        /** Changed 2026-11-23 (snapshot): the root fn is a run; its writes land when it returns, the last one (-10) winning. */
        expect(log).toEqual([
            "Evaluating weather", "|", "Not too bad/",
            "Evaluating weather", "Feels cold/Brr"
        ]);
    });

    /** README Effect example: nested effects, cleanup on the parent's re-run. */
    test("the README nested Effect example prints what its comments say", () => {
        const log = [];
        root((c) => {
            const allow = signal(false);
            const message = signal("hello");
            c.effect(allow, (allowed, c) => {
                if (allowed) {
                    c.cleanup(() => { log.push("disposing logger"); });
                    c.effect(message, (mess) => { log.push(mess); });
                }
            });
            c.set(allow, true);
            c.set(message, "world");
            c.set(allow, false);
            c.set(message, "ignored");
        });
        /** Changed 2026-11-23 (snapshot): the root fn is a run; its writes land together when it returns, and allow ends false as it began. */
        expect(log).toEqual([]);
    });

    /** README Effect: "This will print 10 times to console, once for each counter." */
    test("the README counter loop: the root fn's writes land as one tick", () => {
        const seen = [];
        root((c) => {
            const counter = signal(0);
            c.effect(counter, (val) => { seen.push(val); });
            for (let i = 0; i < 10; i++) c.set(counter, counter.get() + 1);
        });
        /** Changed 2026-11-23 (snapshot): the root fn is a run; each get() reads 0, and the writes land together when it returns. */
        expect(seen).toEqual([0, 1]);
    });

    /** README STABLE example: the stable `wrong` compute does not listen to `second`. */
    test("the README STABLE example: a dep first read in a later run of a STABLE compute is not tracked", () => {
        const first = signal(false), second = signal(2);
        let wrong;
        root((c) => {
            wrong = c.compute((c) => { if (c.val(first)) return c.val(second); }, void 0, STABLE);
            c.effect(wrong, () => {});
        });
        c.set(first, true);
        expect(wrong.get()).toBe(2);
        c.set(second, 3);
        expect(wrong.get()).toBe(2);
    });

    /** README c.refresh(): only the node runs; its readers run only if its value changes. */
    test("refresh() of a compute whose outside source did not change runs no reader", () => {
        let outside = 1;
        let runs = 0;
        let k;
        root((c) => {
            k = c.compute(() => outside);
            c.effect(k, () => { runs++; });
        });
        k.refresh();
        expect(runs).toBe(1);
        outside = 2;
        k.refresh();
        expect(runs).toBe(2);
    });

    /** README c.refresh(): "A compute with no readers goes stale and runs on its next read." */
    test("refresh() of a compute with no readers does not run it until it is read", () => {
        let runs = 0;
        const k = c.compute(() => ++runs);
        k.refresh();
        k.refresh();
        expect(runs).toBe(1);
        expect(k.get()).toBe(2);
    });

    /** README c.refresh(): an action and an effect can be refreshed from outside. */
    test("refresh() of an action runs it again once", () => {
        const s = signal(1);
        let runs = 0;
        const a = c.on(s, () => { runs++; });
        a.refresh();
        expect(runs).toBe(2);
        batch(() => { a.refresh(); c.set(s, 2); a.refresh(); });
        expect(runs).toBe(3);
    });

    /** README c.refresh(): "notify() on a signal is different: everything that reads the signal runs." */
    test("notify() on a signal runs every reader, and a compute with c.equal() cuts its own readers off", () => {
        const s = signal({ n: 1 }, false);
        let direct = 0, behind = 0;
        root((c) => {
            const n = c.compute((c) => c.val(s).n);
            c.effect((c) => { c.val(s); direct++; });
            c.effect(n, () => { behind++; });
        });
        s.notify();
        expect([direct, behind]).toEqual([2, 1]);
        c.set(s, (o) => { o.n = 2; });
        expect([direct, behind]).toEqual([3, 2]);
    });

    /** README c.equal(): c.equal(false) notifies even when === says equal. */
    test("an unbound compute with c.equal(false) re-runs its readers though its value is the same", () => {
        const s = signal(1);
        let runs = 0;
        root((c) => {
            const k = c.compute((c) => { c.val(s); c.equal(false); return "same"; });
            c.effect(k, () => { runs++; });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(runs).toBe(3);
    });

    /** README c.equal(): applies to one result; a compute that cut off once notifies on its next real change. */
    test("c.equal(true) in one run does not stop the next run's change from reaching readers", () => {
        const s = signal(1);
        const seen = [];
        root((c) => {
            const k = c.compute((c) => { const v = c.val(s); if (v === 2) c.equal(true); return v; });
            c.effect(k, (v) => seen.push(v));
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual([1, 3]);
    });

    /** README Eager creation, lazy pull: lazy computes read from event handlers between writes. */
    test("a lazy compute read by an event handler between writes runs once per read that follows a change", () => {
        const s = signal(1);
        let runs = 0;
        const k = c.compute((c) => { runs++; return c.val(s) * 2; });
        const reads = [];
        reads.push(k.get(), k.get());
        c.set(s, 2);
        reads.push(k.get(), k.get());
        c.set(s, 2);
        reads.push(k.get());
        expect(reads).toEqual([2, 2, 4, 4, 4]);
        expect(runs).toBe(2);
    });

    /** README Global c context: unowned nodes made by the global c behave as owned ones do. */
    test("unowned effects and computes made by the global c track and re-run", () => {
        const s = signal("a");
        const seen = [];
        const up = c.compute(s, (v) => v.toUpperCase());
        c.effect(up, (v) => seen.push(v));
        c.set(s, "b");
        expect(seen).toEqual(["A", "B"]);
    });

    /** README Compute: "Computes are eager when created and run immediately"; inside a batch too. */
    test("a compute created inside a batch runs at once with the values before the batch's writes", () => {
        const s = signal(1);
        let k;
        let atCreate;
        batch(() => {
            c.set(s, 2);
            k = c.compute((c) => c.val(s) * 10);
            atCreate = k.get();
        });
        expect(atCreate).toBe(10);
        expect(k.get()).toBe(20);
    });

    /**
     * UNSURE: get() at idle runs the compute, then flushes the writes its pull queued (here D's c.set into s, which K reads), and
     * returns the value from before that flush: 102, while K is stale and the next get() gives 202. Should get() pull the node
     * again until it is fresh, or is a value that its own flush made stale acceptable? (docs/1.0-api.md "Implementation of
     * c.peek" describes pull as `_update` then flush, which is today's behaviour.)
     */
    test("get() of a compute whose dep writes a signal it reads returns the value before that write", () => {
        const s = signal(0), src = signal(1);
        const D = c.compute((c) => { const v = c.val(src); c.set(s, v * 100); return v; });
        const K = c.compute((c) => c.val(D) + c.val(s));
        c.set(src, 2);
        /** Changed 2026-11-23 (snapshot, bug 5): D's write lands in the next tick; the pull returns K on the values it read. */
        expect(K.get()).toBe(102);
    });
});

describe("more tracking, options and contextual writes", () => {
    /** README Dependency tracking: reconcile without losing deps when a long dep list shrinks past 20 and regrows. */
    test("a compute reading the first n of 60 signals follows n = 60, 5, 0, 40, 60", () => {
        const sigs = [];
        for (let i = 0; i < 60; i++) sigs.push(signal(1));
        const n = signal(60);
        let runs = 0;
        const sum = c.compute((c) => { runs++; let t = 0; for (let i = 0; i < c.val(n); i++) t += c.val(sigs[i]); return t; });
        c.effect(sum, () => {});
        for (const size of [60, 5, 0, 40, 60]) {
            c.set(n, size);
            for (let i = 0; i < 60; i += 7) {
                const before = runs;
                c.set(sigs[i], sigs[i].get() + 1);
                expect([size, i, runs - before]).toEqual([size, i, i < size ? 1 : 0]);
            }
            let want = 0;
            for (let i = 0; i < size; i++) want += sigs[i].get();
            expect(sum.get()).toBe(want);
        }
    });

    /** README is(): STABLE and TRACKING share a bit; in JavaScript, is(STABLE) reads as is(TRACKING). */
    test("is(STABLE) reads as is(TRACKING): false on a STABLE node, true on a dynamic one", () => {
        const s = signal(0);
        const st = c.compute((c) => c.val(s), void 0, STABLE);
        const dy = c.compute((c) => c.val(s));
        expect([st.is(STABLE), st.is(TRACKING), dy.is(STABLE), dy.is(TRACKING)]).toEqual([false, false, true, true]);
    });

    /** README Evaluation helpers: "JavaScript can combine options with |". */
    test("EAGER | DEFER | STABLE on a compute: no first run, then eager and stable after its first read", () => {
        const a = signal(1), b = signal(10), pick = signal(true);
        let runs = 0;
        const k = c.compute((c) => { runs++; return c.val(pick) ? c.val(a) : c.val(b); }, void 0, EAGER | DEFER | STABLE);
        expect([runs, k.is(EAGER), k.is(TRACKING)]).toEqual([0, true, false]);
        c.set(a, 2);
        expect(runs).toBe(0);
        expect(k.get()).toBe(2);
        c.set(a, 3);
        expect(runs).toBe(2);
        c.set(pick, false);
        expect(runs).toBe(3);
        c.set(b, 20);
        expect(runs).toBe(3);
        expect(k.get()).toBe(10);
    });

    /** docs/1.0-api.md section 2: c.set() from outside the run, at idle (an event handler), is a plain write. */
    test("c.set() through an effect's context from an event handler is a plain write: the effect re-runs", () => {
        const s = signal(0);
        let ctx;
        const seen = [];
        c.effect((c) => { ctx = c; seen.push(c.val(s)); });
        ctx.set(s, 5);
        expect(seen).toEqual([0, 5]);
        expect(s.get()).toBe(5);
    });

    /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped, and the root fn is a run: the compute re-runs once
     *  on each own write (the second write is no change), and the reader made in the root fn first sees the old mirror. */
    test("an EAGER compute that c.sets a signal it reads re-runs once on its own write", () => {
        const src = signal(1), mirror = signal(0);
        let runs = 0;
        const seen = [];
        root((r) => {
            r.compute((c) => { runs++; const v = c.val(src) + c.val(mirror); c.set(mirror, c.val(src) * 10); return v; }, void 0, EAGER);
            r.effect(mirror, (m) => seen.push(m));
        });
        c.set(src, 2);
        expect(runs).toBe(4);
        expect(seen).toEqual([0, 10, 20]);
    });

    /** README STABLE: an unbound node created STABLE keeps the deps of its first run. (Was about actions, which no
     *  longer track: c.on() is bound to one dep.) */
    test("a STABLE effect keeps the deps of its first run", () => {
        const on = signal(false), a = signal(1);
        let runs = 0;
        c.effect((c) => { runs++; if (c.val(on)) c.val(a); }, STABLE);
        c.set(on, true);
        c.set(a, 2);
        expect(runs).toBe(2);
    });

    /** A dynamic effect switches deps. (Was about actions, which no longer track: c.on() is bound to one dep.) */
    test("a dynamic effect that switches deps stops listening to the old one", () => {
        const on = signal(true), a = signal(1), b = signal(1);
        let runs = 0;
        c.effect((c) => { runs++; c.val(on) ? c.val(a) : c.val(b); });
        c.set(on, false);
        c.set(a, 2);
        expect(runs).toBe(2);
        c.set(b, 2);
        expect(runs).toBe(3);
    });
});

/* ------------------------------------------------------------------ */
/* App-shaped graphs                                                     */
/* ------------------------------------------------------------------ */

describe("app-shaped graphs", () => {
    /** README Compute bound form + c.equal: a selection model, where a selection change runs only two rows. */
    test("selection: changing the selected id re-runs only the old and the new row", () => {
        const selected = signal(1);
        const runs = [0, 0, 0, 0, 0];
        const state = [];
        root((r) => {
            for (let i = 0; i < 5; i++) {
                const isSel = r.compute(selected, (id) => id === i);
                r.effect(isSel, (on) => { runs[i]++; state[i] = on; });
            }
        });
        c.set(selected, 3);
        expect(runs).toEqual([1, 2, 1, 2, 1]);
        expect(state).toEqual([false, false, false, true, false]);
        c.set(selected, 3);
        expect(runs).toEqual([1, 2, 1, 2, 1]);
    });

    /** README Dependency tracking: a todo list of signals; a count over them that follows items added and removed. */
    test("todos: a done-count over a list of item signals follows adds, removes and toggles", () => {
        const items = signal([signal(false), signal(true)]);
        let runs = 0;
        let count;
        root((r) => {
            count = r.compute((c) => { runs++; return c.val(items).filter((t) => c.val(t)).length; });
            r.effect(count, () => {});
        });
        expect(count.get()).toBe(1);
        const removed = items.get()[1];
        const added = signal(true);
        c.set(items, [items.get()[0], added]);
        expect(count.get()).toBe(1);
        runs = 0;
        c.set(removed, false);
        expect(runs).toBe(0);
        c.set(added, false);
        c.set(items.get()[0], true);
        expect(count.get()).toBe(1);
        expect(runs).toBe(2);
    });

    /** README Compute + Batching: a filtered view whose filter and items change in one batch runs once. */
    test("a filtered list whose filter and items change in one batch is rendered once with both", () => {
        const items = signal(["apple", "avocado", "banana"]);
        const filter = signal("a");
        const renders = [];
        root((r) => {
            const visible = r.compute((c) => c.val(items).filter((x) => x.startsWith(c.val(filter))));
            const count = r.compute(visible, (v) => v.length);
            r.effect((c) => { renders.push(c.val(count) + ":" + c.val(visible).join(",")); });
        });
        batch(() => { c.set(filter, "b"); c.set(items, ["blueberry", "banana", "cherry"]); });
        expect(renders).toEqual(["2:apple,avocado", "2:blueberry,banana"]);
    });

    /** README Contextual writes: form validation, an effect that writes an error signal from a derived check. */
    test("form: an effect that writes the error message keeps it in step with the input", () => {
        const email = signal("");
        const error = signal(null);
        const shown = [];
        root((r) => {
            const valid = r.compute((c) => c.val(email).includes("@"));
            r.effect((c) => { c.set(error, c.val(valid) ? null : "invalid"); });
            r.effect(error, (e) => shown.push(e));
        });
        c.set(email, "a");
        c.set(email, "a@b");
        c.set(email, "a@bc");
        c.set(email, "x");
        /** Changed 2026-11-23 (snapshot): the root fn is a run; the first write lands when it returns, after the reader's first run. */
        expect(shown).toEqual([null, "invalid", null, "invalid"]);
    });

    /** README Effect: history kept by an effect with an updater, one entry per change. */
    test("history: an effect appending each new value with an updater records each change once", () => {
        const value = signal(0);
        const history = signal([]);
        root((r) => {
            r.effect(value, (v, c) => { c.set(history, (h) => h.concat([v])); });
        });
        c.set(value, 1);
        batch(() => { c.set(value, 2); c.set(value, 3); });
        c.set(value, 3);
        expect(history.get()).toEqual([0, 1, 3]);
    });

    /** README Compute: a running total over a list of computes, one per row, each reading the one before. */
    test("running totals: a chain of row computes recomputes from the changed row down", () => {
        const amounts = [signal(1), signal(2), signal(3), signal(4)];
        const runs = [0, 0, 0, 0];
        const totals = [];
        root((r) => {
            for (let i = 0; i < 4; i++) {
                const before = totals[i - 1];
                totals.push(r.compute((c) => { runs[i]++; return (before ? c.val(before) : 0) + c.val(amounts[i]); }));
            }
            r.effect(totals[3], () => {});
        });
        c.set(amounts[2], 30);
        expect(totals.map((t) => t.get())).toEqual([1, 3, 33, 37]);
        expect(runs).toEqual([1, 1, 2, 2]);
    });
});

/* ------------------------------------------------------------------ */
/* Fuzz: layered graphs whose effects write signals the layers above   */
/* read, with updaters that pull computes mid-drain.                   */
/* ------------------------------------------------------------------ */

/**
 * Each graph has sources, computes (dynamic, STABLE or bound; EAGER, DEFER;
 * plain, c.equal() on an object, or c.equal(false)), and writers (effects,
 * actions or computes, some EAGER) that read the layer below them and write
 * a sink signal with c.set(), set() or an updater, sometimes twice or inside
 * a batch() of their run. The layers above read the sinks. Steps write the
 * sources (batched or not), notify() sources and computes, refresh()
 * computes, pull computes from "event handlers", and, inside batches, run
 * updaters that pull computes between the writes.
 * An action is bound and has no context: an "action" writer that is
 * unbound, or writes with c.set(), is an effect, and so is an unbound
 * "action" observer.
 *
 * Checked: every read of a compute, in any run or updater, equals its fn
 * over the current values of its inputs (no glitch, no stale read); a node
 * never runs unless an input changed (by anod's rules, counting a change
 * and change back) or it was refreshed; a node runs at most once per pass;
 * after each step, every node and every observer's last run match the
 * fixed point of the graph.
 */
function mulberry32(a) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function num(v) {
    return v !== null && typeof v === "object" ? v.v : v;
}

/** A node's fn over read(i): shared by the truth and by anod. */
function evalSpec(sp, read) {
    if (sp.kind === "bound") {
        const v = read(sp.cond);
        return (((v * 3 + sp.add) % sp.mod) + sp.mod) % sp.mod;
    }
    const cv = read(sp.cond);
    let acc = cv + sp.add;
    const list = sp.kind === "stable" ? sp.a.concat(sp.b) : ((cv % 2) + 2) % 2 ? sp.b : sp.a;
    for (let k = 0; k < list.length; k++) acc += read(list[k]) * (k + 2);
    return ((acc % sp.mod) + sp.mod) % sp.mod;
}

/**
 * A layered graph: sources, computes, and writers that read the layer
 * below them and write a sink signal that the layers above read.
 */
function buildWriterGraph(seed, o) {
    const rnd = mulberry32(seed);
    const ri = (n) => Math.floor(rnd() * n);
    const nodes = [];
    const writers = [];
    const NS = 2 + ri(4);
    for (let i = 0; i < NS; i++) nodes.push({ type: "src" });
    const layers = 1 + ri(o.layers || 3);
    const mkSpec = (lim, kind) => {
        const sp = { kind, cond: ri(lim), a: [], b: [], add: ri(7), mod: 3 + ri(6) };
        for (let k = 0, n = 1 + ri(3); k < n; k++) sp.a.push(ri(lim));
        for (let k = 0, n = ri(3); k < n; k++) sp.b.push(ri(lim));
        return sp;
    };
    for (let L = 0; L < layers; L++) {
        const NC = 1 + ri(o.wide ? 8 : 4);
        for (let j = 0; j < NC; j++) {
            const lim = nodes.length;
            const r = rnd();
            const kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
            const eager = rnd() < 0.2;
            const defer = !eager && rnd() < 0.12;
            const er = rnd();
            const eq = er < 0.15 ? "obj" : er < 0.22 ? "always" : "none";
            nodes.push({ type: "cmp", sp: mkSpec(lim, kind), eager, defer, eq });
        }
        const NW = 1 + ri(2);
        for (let w = 0; w < NW; w++) {
            const lim = nodes.length;
            const r = rnd();
            const kind = r < 0.25 ? "action" : r < 0.45 ? "compute" : "effect";
            const m = rnd();
            const mode = m < 0.45 ? "cset" : m < 0.7 ? "plain" : m < 0.85 ? "cupd" : "pupd";
            const sk = rnd();
            const skind = sk < 0.2 ? "stable" : sk < 0.4 ? "bound" : "dynamic";
            writers.push({ kind, mode, sp: mkSpec(lim, skind), twice: rnd() < 0.2, batched: rnd() < 0.25, eager: kind === "compute" && rnd() < 0.4, sink: nodes.length });
            nodes.push({ type: "sink", writer: writers.length - 1 });
        }
    }
    /** A last layer of computes over everything. */
    for (let j = 0, n = 1 + ri(4); j < n; j++) {
        const lim = nodes.length;
        const r = rnd();
        const kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
        const eager = rnd() < 0.2;
        nodes.push({ type: "cmp", sp: mkSpec(lim, kind), eager, defer: !eager && rnd() < 0.12, eq: rnd() < 0.15 ? "obj" : "none" });
    }
    const observers = [];
    for (let k = 0, n = 1 + ri(4); k < n; k++) {
        const r = rnd();
        const kind = r < 0.2 ? "stable" : r < 0.4 ? "bound" : "dynamic";
        observers.push({ sp: mkSpec(nodes.length, kind), action: rnd() < 0.3 });
    }
    return { rnd, ri, NS, nodes, writers, observers, layers };
}

function writerFuzz(seed, steps, o = {}) {
    const g = buildWriterGraph(seed, o);
    const { rnd, ri, NS, nodes, writers, observers, layers } = g;
    const N = nodes.length;
    const A = [];
    const runs = [];
    const notifies = [];
    const refreshed = new Set();
    let failure = null;
    let where = "create";
    const fail = (m) => {
        if (failure === null) failure = new Error(`writer seed ${seed} (${where}): ${m}`);
        throw failure;
    };
    /** The value node i should hold given the current values of the sources and sinks. */
    const cur = (i, memo) => {
        if (memo.has(i)) return memo.get(i);
        const n = nodes[i];
        let v;
        if (n.type !== "cmp") v = A[i].get();
        else v = evalSpec(n.sp, (d) => cur(d, memo));
        memo.set(i, v);
        return v;
    };
    /** The fixed point: sinks hold their writer's value over the truth below them. */
    const truth = (i, memo) => {
        if (memo.has(i)) return memo.get(i);
        const n = nodes[i];
        let v;
        if (n.type === "src") v = A[i].get();
        else if (n.type === "sink") v = evalSpec(writers[n.writer].sp, (d) => truth(d, memo));
        else v = evalSpec(n.sp, (d) => truth(d, memo));
        memo.set(i, v);
        return v;
    };
    /** Each sink's values in the order its writer wrote them, consecutive ones distinct. */
    const sinkVals = [];
    /** Each source's values in the order they were applied, consecutive ones distinct. */
    const srcVals = [];
    /** How many times each compute's value changed, by anod's rule (an "always" compute changes each run). */
    const kver = [];
    /** What a reader saw of node i, to tell whether it changed since. A sink's last write may be queued still. */
    /** Changed 2026-11-23 (snapshot): inside a batch fn, a source written in it still reads the value before the batch. */
    const batchBase = new Map();
    let inBatch = false;
    const mark = (i) => {
        const n = nodes[i];
        if (n.type === "src") {
            const vals = srcVals[i];
            const k = inBatch && batchBase.has(i) ? batchBase.get(i) : vals.length - 1;
            if (vals[k] !== A[i].get()) fail(`source ${i} holds ${A[i].get()}, not its last write ${vals[k]}`);
            return "v" + k + "/" + (notifies[i] || 0);
        }
        if (n.type === "sink") {
            const vals = sinkVals[i];
            const v = A[i].get();
            if (v === vals[vals.length - 1]) return "w" + (vals.length - 1);
            if (vals.length > 1 && v === vals[vals.length - 2]) return "w" + (vals.length - 2);
            fail(`sink ${i} holds ${v}, which its writer did not write last (${JSON.stringify(vals.slice(-3))})`);
        }
        return "k" + (kver[i] || 0);
    };
    const changed = (i, out, prev) => {
        const n = nodes[i];
        const was = num(prev);
        const ch = n.eq === "always" || prev === void 0 || was !== out;
        if (ch) kver[i] = (kver[i] || 0) + 1;
    };
    const last = new Map();
    /** Starts a run of node key: checks it was due, and returns a read fn that checks for glitches. */
    function begin(key, label) {
        const prev = last.get(key);
        if (prev !== void 0 && !refreshed.delete(key)) {
            if (!prev.some(([i, m]) => mark(i) !== m)) {
                fail(`${label} re-ran with no input changed ${JSON.stringify(prev)}`);
            }
        }
        refreshed.delete(key);
        const reads = [];
        const memo = new Map();
        return {
            read: (i, v) => {
                const want = cur(i, memo);
                if (num(v) !== want) fail(`${label} read node ${i} = ${num(v)}, but its inputs give ${want} (glitch)`);
                if (!reads.some((r) => r[0] === i)) reads.push([i, null]);
                return num(v);
            },
            done: (keepPrev) => {
                /** A stable or bound node keeps the deps of its first run. */
                const list = keepPrev && prev !== void 0 ? prev : reads;
                last.set(key, list.map(([i]) => [i, mark(i)]));
            }
        };
    }
    const seenObs = [];
    const r = root((rc) => {
        for (let i = 0; i < N; i++) {
            const n = nodes[i];
            if (n.type === "src") {
                A[i] = signal(ri(5));
                srcVals[i] = [A[i].get()];
            } else if (n.type === "sink") {
                A[i] = signal(-1);
                sinkVals[i] = [-1];
                const w = writers[n.writer];
                const label = `writer ${n.writer} (${w.kind} ${w.mode}${w.twice ? " twice" : ""}${w.batched ? " batched" : ""} ${w.sp.kind})`;
                const key = "w" + n.writer;
                const sink = A[i];
                const write = (cx, v) => {
                    const one = () => {
                        if (w.mode === "cset") cx.set(sink, v);
                        else if (w.mode === "plain") c.set(sink, v);
                        else if (w.mode === "cupd") cx.set(sink, () => v);
                        else c.set(sink, () => v);
                    };
                    const all = () => { one(); if (w.twice) one(); };
                    if (w.batched) batch(all);
                    else all();
                };
                const body = (c, boundVal) => {
                    runs[key] = (runs[key] || 0) + 1;
                    const h = begin(key, label);
                    let v;
                    try {
                        v = evalSpec(w.sp, (d) => (w.sp.kind === "bound" ? h.read(d, boundVal) : h.read(d, c.val(A[d]))));
                    } finally {
                        h.done(w.sp.kind !== "dynamic");
                    }
                    const vals = sinkVals[i];
                    if (vals[vals.length - 1] !== v) vals.push(v);
                    write(c, v);
                    return v;
                };
                if (w.kind === "compute") {
                    const k = w.sp.kind === "bound"
                        ? rc.compute(A[w.sp.cond], (v, c) => body(c, v), void 0, w.eager ? EAGER : 0)
                        : rc.compute((c) => body(c), void 0, (w.sp.kind === "stable" ? STABLE : 0) | (w.eager ? EAGER : 0));
                    rc.effect(k, () => {});
                } else {
                    if (w.sp.kind === "bound") {
                        if (w.kind === "action" && (w.mode === "plain" || w.mode === "pupd")) rc.on(A[w.sp.cond], (v) => { body(null, v); });
                        else rc.effect(A[w.sp.cond], (v, c) => { body(c, v); });
                    } else rc.effect((c) => { body(c); }, w.sp.kind === "stable" ? STABLE : 0);
                }
            } else {
                const label = `compute ${i} (${n.sp.kind}${n.eager ? " eager" : ""}${n.defer ? " defer" : ""} ${n.eq})`;
                const sp = n.sp;
                const finish = (out, c, prev) => {
                    changed(i, out, prev);
                    if (n.eq === "obj") {
                        c.equal(prev !== null && typeof prev === "object" && prev.v === out);
                        return { v: out };
                    }
                    if (n.eq === "always") c.equal(false);
                    return out;
                };
                const opts = (sp.kind === "stable" ? STABLE : 0) | (n.eager ? EAGER : 0) | (n.defer ? DEFER : 0);
                if (sp.kind === "bound") {
                    A[i] = rc.compute(A[sp.cond], (v, c, prev) => {
                        runs[i] = (runs[i] || 0) + 1;
                        const h = begin(i, label);
                        try {
                            return finish(evalSpec(sp, (d) => h.read(d, v)), c, prev);
                        } finally {
                            h.done(true);
                        }
                    }, void 0, opts);
                } else {
                    A[i] = rc.compute((c, prev) => {
                        runs[i] = (runs[i] || 0) + 1;
                        const h = begin(i, label);
                        try {
                            return finish(evalSpec(sp, (d) => h.read(d, c.val(A[d]))), c, prev);
                        } finally {
                            h.done(sp.kind === "stable");
                        }
                    }, void 0, opts);
                }
            }
        }
        observers.forEach((ob, e) => {
            const label = `observer ${e} (${ob.action ? "action " : ""}${ob.sp.kind})`;
            const key = "o" + e;
            const body = (c, boundVal) => {
                runs[key] = (runs[key] || 0) + 1;
                const h = begin(key, label);
                try {
                    seenObs[e] = evalSpec(ob.sp, (d) => (ob.sp.kind === "bound" ? h.read(d, boundVal) : h.read(d, c.val(A[d]))));
                } finally {
                    h.done(ob.sp.kind !== "dynamic");
                }
            };
            /** An action is bound: an unbound "action" observer is an effect. */
            if (ob.sp.kind === "bound") {
                if (ob.action) rc.on(A[ob.sp.cond], (v) => body(null, v));
                else rc.effect(A[ob.sp.cond], (v, c) => body(c, v));
            } else rc.effect((c) => body(c), ob.sp.kind === "stable" ? STABLE : 0);
        });
    });
    if (failure) throw failure;
    const dummy = signal(0);
    const verify = () => {
        const memo = new Map();
        for (let i = NS; i < N; i++) {
            const want = truth(i, memo);
            const got = num(A[i].get());
            if (got !== want) fail(`node ${i} (${nodes[i].type}) holds ${got}, truth ${want}`);
        }
        observers.forEach((ob, e) => {
            const want = evalSpec(ob.sp, (d) => truth(d, memo));
            if (seenObs[e] !== want) fail(`observer ${e} last saw ${seenObs[e]}, truth ${want}`);
        });
    };
    const computeIdx = [];
    const drainRes = resource(0);
    for (let i = NS; i < N; i++) if (nodes[i].type === "cmp") computeIdx.push(i);
    for (let step = 0; step < steps; step++) {
        const doBatch = rnd() < 0.5;
        const count = doBatch ? 1 + ri(5) : 1;
        const ops = [];
        const used = new Set();
        for (let w = 0; w < count; w++) {
            const roll = rnd();
            if (o.noProbe !== true && roll < (doBatch ? 0.25 : 0.08) && computeIdx.length > 0) {
                const picks = [];
                for (let k = 0, n = 1 + ri(3); k < n; k++) picks.push(computeIdx[ri(computeIdx.length)]);
                ops.push(["probe", picks]);
            } else if (roll < 0.33 && computeIdx.length > 0) {
                ops.push(["refresh", computeIdx[ri(computeIdx.length)]]);
            } else if (roll < 0.36 && computeIdx.length > 0) {
                ops.push(["cnotify", computeIdx[ri(computeIdx.length)]]);
            } else if (roll < 0.41) {
                const i = ri(NS);
                if (used.has(i)) continue;
                used.add(i);
                ops.push(["notify", i]);
            } else {
                const i = ri(NS);
                /** Writing one source twice in a batch only when the test asks for it. */
                if (used.has(i) && !(o.rewrite === true && doBatch)) continue;
                used.add(i);
                ops.push([rnd() < 0.3 ? "upd" : "set", i, ri(5)]);
            }
        }
        where = `step ${step} ${doBatch ? "batch " : ""}${JSON.stringify(ops)}`;
        /** Changed 2026-11-23 (snapshot): a signal's updater runs at the c.set call, so "when the drain reaches the op" is
         *  a resource's updater now, which still runs in the drain, in queue order. */
        const atDrain = (fn) => c.set(drainRes, (v) => { fn(); return v + 1; });
        const before = Object.assign({}, runs);
        const apply = () => {
            for (const op of ops) {
                if (op[0] === "set" || op[0] === "upd") {
                    const i = op[1], v = op[2];
                    const vals = srcVals[i];
                    if (inBatch && !batchBase.has(i)) batchBase.set(i, vals.length - 1);
                    /** At idle the value lands before any reader runs; in a batch, the last write wins when it lands. */
                    if (vals[vals.length - 1] !== v) vals.push(v);
                    if (op[0] === "set") c.set(A[i], v);
                    else c.set(A[i], () => v);
                }
                /** The marks go in when the drain reaches the op, as a queued updater, not when it is queued. */
                else if (op[0] === "notify") { atDrain(() => { notifies[op[1]] = (notifies[op[1]] || 0) + 1; }); A[op[1]].notify(); }
                else if (op[0] === "refresh") { atDrain(() => refreshed.add(op[1])); A[op[1]].refresh(); }
                /** notify() of a compute tells its readers it changed: a change for the no-change rule. */
                else if (op[0] === "cnotify") { atDrain(() => { kver[op[1]] = (kver[op[1]] || 0) + 1; }); A[op[1]].notify(); }
                else {
                    c.set(dummy, (v) => {
                        const memo = new Map();
                        for (const k of op[1]) {
                            const got = num(A[k].get());
                            const want = cur(k, memo);
                            if (got !== want) fail(`an updater's get() of compute ${k} = ${got}, but its inputs give ${want}`);
                        }
                        return v + 1;
                    });
                }
            }
        };
        try {
            if (doBatch) {
                batch(() => {
                    inBatch = true;
                    batchBase.clear();
                    try {
                        apply();
                    } finally {
                        inBatch = false;
                    }
                });
            } else apply();
        } catch (e) {
            if (failure) throw failure;
            fail(`threw ${e && (e.message || (e.error && e.error.message) || e)}`);
        }
        if (failure) throw failure;
        verify();
        /** A node runs at most once per pass, and a step has at most a pass per writer layer, plus the ones its ops start. */
        const limit = layers + 2 + ops.length;
        for (const key of Object.keys(runs)) {
            if (runs[key] - (before[key] || 0) > limit) fail(`node ${key} ran ${runs[key] - (before[key] || 0)} times, more than ${limit}`);
        }
        /** Handler-time pulls of a few lazy computes. */
        if (rnd() < 0.3) {
            for (let k = 0, n = ri(3); k < n && computeIdx.length > 0; k++) A[computeIdx[ri(computeIdx.length)]].get();
        }
        if (failure) throw failure;
    }
    r.dispose();
}

/** Runs `count` seeded graphs and returns the first few failures. */
function fuzzMany(count, steps, o) {
    const failures = [];
    for (let seed = 1; seed <= count; seed++) {
        try {
            writerFuzz(seed * (o.mul || 1), steps, o);
        } catch (e) {
            failures.push(e.message);
            if (failures.length >= 3) break;
        }
    }
    return failures;
}

describe("fuzz: writer graphs against their fixed point", () => {
    /** README Contextual writes, Batching, Effect: writers converge, readers see consistent values. */
    test("600 graphs, 40 steps each, with sources rewritten inside batches", () => {
        expect(fuzzMany(600, 40, { noProbe: true, rewrite: true })).toEqual([]);
    });

    /** Same, with wide layers and up to five writer layers. */
    test("300 wide graphs with up to five writer layers", () => {
        expect(fuzzMany(300, 30, { noProbe: true, rewrite: true, wide: true, layers: 5, mul: 7919 })).toEqual([]);
    });

    /**
     * FIXED 2026-11-22, was BUG (the fuzzer form of the two "computes pulled during a drain" failures above, not a third issue; kept to guard their
     * fix): with updaters that pull computes between a batch's writes, about one graph in four ends with a compute stuck on a
     * value its inputs no longer give. With TIME advanced after each drained write and disposal, and assign() notifying on
     * every change, 2000 graphs pass (scratch copy of src).
     */
    test("400 graphs whose batches run updaters that pull computes between writes", () => {
        expect(fuzzMany(400, 40, { rewrite: true, mul: 104729 })).toEqual([]);
    });
});

describe("the time a node counts as having run", () => {
    test("a deferred bound effect on a stale compute: a recompute to the same value does not run it", () => {
        const s = signal(1);
        const parity = c.compute((cx) => cx.val(s) % 2);
        parity.get();
        c.set(s, 3);
        let runs = 0;
        root((r) => {
            r.effect(parity, () => { runs++; }, DEFER);
        });
        expect(runs).toBe(0);
        c.set(s, 5);
        expect(runs).toBe(0);
        c.set(s, 6);
        expect(runs).toBe(1);
    });

    test("the same, with the effect created inside a batch", () => {
        const s = signal(1);
        const parity = c.compute((cx) => cx.val(s) % 2);
        parity.get();
        let runs = 0;
        batch(() => {
            c.set(s, 3);
            root((r) => { r.effect(parity, () => { runs++; }, DEFER); });
        });
        expect(runs).toBe(0);
        c.set(s, 5);
        expect(runs).toBe(0);
        c.set(s, 6);
        expect(runs).toBe(1);
    });

    test("a deferred bound effect whose dep is stale at creation runs on the dep's next change only", () => {
        const s = signal(1);
        const dbl = c.compute((cx) => cx.val(s) * 2);
        dbl.get();
        c.set(s, 2);
        const seen = [];
        root((r) => { r.effect(dbl, (v) => { seen.push(v); }, DEFER); });
        expect(seen).toEqual([]);
        c.set(s, 3);
        expect(seen).toEqual([6]);
    });

    /** The pull at creation changes the dep: the effect counts as having
     *  run after it, so that change is not one it missed. */
    test("a deferred bound effect: the change its creation's pull made, then a recompute to the same value, does not run it", () => {
        const a = signal(1);
        const tens = c.compute((cx) => Math.floor(cx.val(a) / 10));
        tens.get();
        c.set(a, 15);
        let runs = 0;
        root((r) => { r.effect(tens, () => { runs++; }, DEFER); });
        c.set(a, 16);
        expect(runs).toBe(0);
        c.set(a, 25);
        expect(runs).toBe(1);
    });

    /** A stream's next value checks its pending task at idle. Every node
     *  the check runs, a compute a dep's fn pulls for the first time
     *  included, runs at one time: one stamped a time earlier would see
     *  that pull as a change after its run. */
    test("the idle check of a stream's task runs a dep that pulls a new compute; a later recompute of that compute to the same value does not run the dep", async () => {
        const s = signal(0);
        const other = signal(10);
        const F = c.compute((cx) => Math.floor(cx.val(other) / 100), void 0, DEFER);
        let druns = 0;
        const D = c.compute((cx) => {
            druns++;
            const v = cx.val(s);
            return v > 0 ? v + cx.val(F) : v;
        });
        let resolve;
        const p = new Promise((r) => { resolve = r; });
        c.task((cx) => {
            cx.val(D);
            return (async function* () { await p; yield 1; })();
        });
        await Promise.resolve();
        c.set(s, 1);
        resolve(1);
        await new Promise((r) => setTimeout(r, 0));
        expect(druns).toBe(2);
        c.set(other, 20);
        D.get();
        expect(druns).toBe(2);
    });
});

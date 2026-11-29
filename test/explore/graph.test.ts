import { describe, describeSrc, test, expect } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import { flush } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { ReceiverFields, SenderFields } from "#anod-internal";
import type { Compute, Effect, Signal } from "#anod";

/**
 * Adversarial tests for the reactive graph: dependency tracking,
 * propagation and the evaluation options. Tests that are known to
 * fail carry a comment above them with expected vs actual and the
 * root cause in src/internal.js.
 */

const FLAG_DISPOSED = 1 << 3;

/** Counts live occurrences of `node` in `sender`'s subscriber list. */
function subCount(sender: SenderFields, node: ReceiverFields) {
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
function depsOf(node: ReceiverFields) {
    const out: SenderFields[] = [];
    if (node._dep1 !== null) {
        out.push(node._dep1);
    }
    if (node._deps !== null) {
        for (let i = 0; i < node._deps.length; i += 2) {
            out.push(node._deps[i] as SenderFields);
        }
    }
    return out;
}

/** Every dep has exactly one back-pointer to `node`, no dep listed twice. */
function expectIntegrity(node: ReceiverFields) {
    const deps = depsOf(node);
    expect(new Set(deps).size).toBe(deps.length);
    for (const dep of deps) {
        expect(subCount(dep, node)).toBe(1);
    }
}

describeSrc("dynamic dependencies", () => {
    test("switching branches stops reacting to the inactive branch", () => {
        const cond = c.signal(true);
        const a = c.signal("a");
        const b = c.signal("b");
        let runs = 0;
        const pick = c.compute((cx) => {
            runs++;
            return cx.get(cond) ? cx.get(a) : cx.get(b);
        });
        const seen: string[] = [];
        c.effect((cx) => {
            seen.push(cx.get(pick));
        });
        c.set(b, "b2");
        expect(runs).toBe(1);
        c.set(cond, false);
        expect(seen).toEqual(["a", "b2"]);
        c.set(a, "a2");
        expect(runs).toBe(2);
        c.set(b, "b3");
        c.set(cond, true);
        expect(seen).toEqual(["a", "b2", "b3", "a2"]);
        expectIntegrity(pick);
    });

    /**
     * BUG. Expected: after the effect stops reading `s`, writes to `s` no
     * longer re-run it. Actual: it re-runs on every write to `s`.
     * Root cause: clearReceiver (src/internal.js:3003-3027) only bumps
     * `_tombstones` when the receiver sits in `_subs` (not `_sub1`); the
     * entry stays in place, and `_purge` (src/internal.js:877-916) only
     * compacts FLAG_DISPOSED entries, so a live receiver that dropped
     * the dep is never removed and notify() (src/internal.js:3374) keeps
     * waking it.
     */
    test("a dep dropped while the receiver sits in a shared _subs array no longer wakes it", () => {
        const s = c.signal(0);
        const mode = c.signal(true);
        const t = c.signal(0);
        /** Occupy `_sub1` so the dynamic effect lands in `s._subs`. */
        c.effect((cx) => {
            cx.get(s);
        });
        let runs = 0;
        c.effect((cx) => {
            runs++;
            if (cx.get(mode)) {
                cx.get(s);
            } else {
                cx.get(t);
            }
        });
        for (let i = 0; i < 4; i++) {
            c.effect((cx) => {
                cx.get(s);
            });
        }
        c.set(mode, false);
        expect(runs).toBe(2);
        c.set(s, 1);
        c.set(s, 2);
        expect(runs).toBe(2);
    });

    /**
     * BUG. Expected: toggling a dynamic dep on and off keeps at most one
     * entry for the receiver in the sender's subscriber list. Actual:
     * every re-subscribe appends a new entry while the old one is never
     * removed (20 toggles -> 21 entries), so `_subs` grows without
     * bound on a live node. Same root cause as above: clearReceiver
     * (src/internal.js:3003) leaves the entry, `_purge`
     * (src/internal.js:895, 911) only drops FLAG_DISPOSED entries, and
     * patchDeps (src/internal.js:3286-3299) connects again.
     */
    test("toggling a dep on and off does not grow the sender's subscriber list", () => {
        const s = c.signal(0);
        for (let i = 0; i < 4; i++) {
            c.effect((cx) => {
                cx.get(s);
            });
        }
        const mode = c.signal(true);
        const e = c.effect((cx) => {
            if (cx.get(mode)) {
                cx.get(s);
            }
        });
        for (let i = 0; i < 20; i++) {
            c.set(mode, false);
            c.set(mode, true);
        }
        expect(subCount(s, e)).toBe(1);
    });

    test("reading the same sender several times in one run subscribes once", () => {
        const s = c.signal(1);
        const x = c.compute((cx) => cx.get(s) * 2);
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            cx.get(s);
            cx.get(x);
            cx.get(s);
            cx.get(x);
            cx.get(s);
        });
        expect(depsOf(e).length).toBe(2);
        expectIntegrity(e);
        c.set(s, 2);
        expect(runs).toBe(2);
        expectIntegrity(e);
        expect(subCount(s, x)).toBe(1);
    });

    test("1 -> 2 -> 3 -> 1 dep transitions keep tracking exact", () => {
        const sigs = [c.signal(0), c.signal(0), c.signal(0)];
        const width = c.signal(1);
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            const n = cx.get(width);
            for (let i = 0; i < n; i++) {
                cx.get(sigs[i]);
            }
        });
        const bump = (i: number) => c.set(sigs[i], c.peek(sigs[i]) + 1);
        /** width 1: sigs[0] is read */
        bump(0);
        expect(runs).toBe(2);
        bump(1);
        expect(runs).toBe(2);
        c.set(width, 2);
        expect(runs).toBe(3);
        bump(1);
        expect(runs).toBe(4);
        c.set(width, 3);
        bump(2);
        expect(runs).toBe(6);
        c.set(width, 1);
        expect(runs).toBe(7);
        bump(1);
        bump(2);
        expect(runs).toBe(7);
        bump(0);
        expect(runs).toBe(8);
        expectIntegrity(e);
        expect(depsOf(e).length).toBe(2);
    });

    test("150 deps: reverse order, then drop every other one, tracking stays exact", () => {
        const N = 150;
        const sigs = Array.from({ length: N }, (_, i) => c.signal(i));
        const mode = c.signal("forward");
        let runs = 0;
        const sum = c.compute((cx) => {
            runs++;
            const m = cx.get(mode);
            let total = 0;
            if (m === "forward") {
                for (let i = 0; i < N; i++) {
                    total += cx.get(sigs[i]);
                }
            } else if (m === "reverse") {
                for (let i = N - 1; i >= 0; i--) {
                    total += cx.get(sigs[i]);
                }
            } else {
                for (let i = 0; i < N; i += 2) {
                    total += cx.get(sigs[i]);
                }
            }
            return total;
        });
        const seen: number[] = [];
        c.effect((cx) => {
            seen.push(cx.get(sum));
        });
        const full = (N * (N - 1)) / 2;
        expect(c.peek(sum)).toBe(full);
        c.set(mode, "reverse");
        expect(c.peek(sum)).toBe(full);
        expectIntegrity(sum);
        c.set(sigs[N - 1], N - 1 + 10);
        expect(c.peek(sum)).toBe(full + 10);
        c.set(mode, "even");
        expectIntegrity(sum);
        expect(depsOf(sum).length).toBe(N / 2 + 1);
        const before = runs;
        c.set(sigs[1], 1000);
        c.set(sigs[N - 1], -5);
        expect(runs).toBe(before);
        c.set(sigs[2], 2 + 7);
        expect(runs).toBe(before + 1);
        let even = 0;
        for (let i = 0; i < N; i += 2) {
            even += c.peek(sigs[i]);
        }
        expect(seen[seen.length - 1]).toBe(even);
    });

    test("dep order changing between runs keeps one subscription per dep", () => {
        const a = c.signal(1);
        const b = c.signal(2);
        const d = c.signal(3);
        const order = c.signal(0);
        const orders = [
            [a, b, d],
            [d, b, a],
            [b, d, a],
            [a, d],
            [d, a, b]
        ];
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            for (const s of orders[cx.get(order)]) {
                cx.get(s);
            }
        });
        for (let i = 1; i < orders.length; i++) {
            c.set(order, i);
            expectIntegrity(e);
            expect(new Set(depsOf(e))).toEqual(new Set([order, ...orders[i]]));
        }
        const r = runs;
        c.set(a, 10);
        c.set(b, 20);
        c.set(d, 30);
        expect(runs).toBe(r + 3);
    });



    /**
     * BUG. Expected: a compute that stops reading its only dep `y` (a
     * compute other effects also read) keeps working when `y` changes
     * again. Actual: the second write throws "null is not an object
     * (evaluating 'dep._flag')". Root cause: two defects combine.
     * clearReceiver (src/internal.js:3003-3027) leaves `x` in `y._subs`,
     * so `y` keeps notifying it PENDING; and patchDeps, after dropping
     * dep1 with nothing left (src/internal.js:3231-3241), returns without
     * clearing FLAG_SINGLE, so _refresh -> checkSingle dereferences the
     * null `_dep1` (src/internal.js:3457-3458).
     */
    test("compute that stops reading its only shared compute dep survives later writes", () => {
        const s = c.signal(1);
        const y = c.compute((cx) => cx.get(s) * 2);
        /** Two other readers so `x` lands in `y._subs`, not `y._sub1`. */
        c.effect((cx) => {
            cx.get(y);
        });
        c.effect((cx) => {
            cx.get(y);
        });
        let use = true;
        const x = c.compute((cx) => (use ? cx.get(y) : -1));
        const trig = c.signal(0);
        const seen: number[] = [];
        c.effect((cx) => {
            cx.get(trig);
            seen.push(cx.get(x));
        });
        use = false;
        c.set(s, 2);
        expect(() => c.set(s, 3)).not.toThrow();
        expect(seen).toEqual([2, -1]);
    });

    /**
     * BUG. Expected: a task that reads `a` before an await and the compute
     * `xc` after it re-runs when `xc` changes, and the effect sees 201.
     * Actual: the task never re-runs; seen stays ["loading", 101] and
     * t.get() stays 101. Root cause: subscribe(), used for reads while
     * FLAG_LOADING (src/internal.js:2949-2962), appends to `_deps` but
     * does not clear FLAG_SINGLE (unlike _read, src/internal.js:751-752),
     * which setup set because only `a` was read synchronously
     * (src/internal.js:2386-2387). checkSingle (src/internal.js:3456)
     * then only checks `a` and clears the PENDING flag.
     * PORTED to callbacks (2026-11-28).
     */
    test("task re-runs when a compute it read in a step changes", async () => {
        const a = c.signal(1);
        const s = c.signal(1);
        const xc = c.compute((cx) => cx.get(s) * 100);
        const t = c.task((cx) => {
            const v = cx.get(a);
            cx.suspend(Promise.resolve(), () => v + cx.get(xc));
        });
        const seen: (string | void)[] = [];
        const app = c.root((r) => {
            r.effect((cx) => {
                seen.push(cx.loading(t) ? "loading" : cx.get(t));
            });
        });
        await new Promise((r) => setTimeout(r, 10));
        expect(seen).toEqual(["loading", 101]);
        c.set(s, 2);
        await new Promise((r) => setTimeout(r, 10));
        expect(seen[seen.length - 1]).toBe(201);
        c.dispose(app);
    });

    test("bound computes mixed with dynamic reads in one effect", () => {
        const a = c.signal(1);
        const b = c.signal(10);
        const useB = c.signal(false);
        const doubled = c.compute(a, (v) => v * 2);
        const tripled = c.compute(b, (v) => v * 3);
        const seen: number[] = [];
        const e = c.effect((cx) => {
            let v = cx.get(doubled);
            if (cx.get(useB)) {
                v += cx.get(tripled);
            }
            seen.push(v);
        });
        c.set(b, 11);
        expect(seen).toEqual([2]);
        c.set(useB, true);
        expect(seen).toEqual([2, 35]);
        c.set(a, 2);
        c.set(b, 12);
        expect(seen).toEqual([2, 35, 37, 40]);
        c.set(useB, false);
        c.set(b, 13);
        expect(seen).toEqual([2, 35, 37, 40, 4]);
        expectIntegrity(e);
    });
});

describeSrc("version stamping across nesting", () => {
    test("outer effect reads A, pulls a stale inner compute that reads A, reads A again", () => {
        const a = c.signal(1);
        const gate = c.signal(false);
        const extra = c.signal(0);
        let innerRuns = 0;
        const inner = c.compute((cx) => {
            innerRuns++;
            return cx.get(a) + 100;
        });
        let runs = 0;
        const seen: number[][] = [];
        const e = c.effect((cx) => {
            runs++;
            const x = cx.get(a);
            if (cx.get(gate)) {
                cx.get(extra);
            }
            const y = cx.get(inner);
            seen.push([x, y, cx.get(a)]);
        });
        /** Make both a and the dep set change in one run, forcing patchDeps. */
        c.batch(() => {
            c.set(a, 2);
            c.set(gate, true);
        });
        expect(seen[seen.length - 1]).toEqual([2, 102, 2]);
        expectIntegrity(e);
        expectIntegrity(inner);
        c.set(a, 3);
        expect(seen[seen.length - 1]).toEqual([3, 103, 3]);
        c.set(gate, false);
        c.set(a, 4);
        expect(seen[seen.length - 1]).toEqual([4, 104, 4]);
        expectIntegrity(e);
        expect(new Set(depsOf(e))).toEqual(new Set([a, gate, inner]));
    });

    test("sibling computes share deps but read them in opposite orders", () => {
        const a = c.signal(1);
        const b = c.signal(2);
        const flip = c.signal(false);
        const left = c.compute((cx) => (cx.get(flip) ? cx.get(b) * 10 + cx.get(a) : cx.get(a) * 10 + cx.get(b)));
        const right = c.compute((cx) => (cx.get(flip) ? cx.get(a) - cx.get(b) : cx.get(b) - cx.get(a)));
        const seen: number[][] = [];
        const e = c.effect((cx) => {
            const l = cx.get(left);
            const x = cx.get(a);
            const r = cx.get(right);
            seen.push([l, x, r, cx.get(b)]);
        });
        c.set(flip, true);
        expect(seen[seen.length - 1]).toEqual([21, 1, -1, 2]);
        c.batch(() => {
            c.set(a, 5);
            c.set(flip, false);
        });
        expect(seen[seen.length - 1]).toEqual([52, 5, -3, 2]);
        c.set(b, 7);
        expect(seen[seen.length - 1]).toEqual([57, 5, 2, 7]);
        expectIntegrity(e);
        expectIntegrity(left);
        expectIntegrity(right);
    });

    test("deferred compute first evaluated inside a running effect tracks its own deps", () => {
        const a = c.signal(1);
        const b = c.signal(2);
        let lazyRuns = 0;
        const lazy = c.compute((cx) => {
            lazyRuns++;
            return cx.get(a) + cx.get(b);
        }, void 0, Mode.Lazy);
        expect(lazyRuns).toBe(0);
        const seen: number[] = [];
        const e = c.effect((cx) => {
            const x = cx.get(a);
            seen.push(x + cx.get(lazy)!);
        });
        expect(seen).toEqual([4]);
        c.set(b, 3);
        expect(seen).toEqual([4, 5]);
        c.set(a, 2);
        expect(seen).toEqual([4, 5, 7]);
        expectIntegrity(e);
        expectIntegrity(lazy);
        expect(new Set(depsOf(e))).toEqual(new Set([a, lazy]));
    });

    test("compute created inside an effect run reads a dep the effect already read", () => {
        const a = c.signal(1);
        const b = c.signal(1);
        const seen: number[][] = [];
        let made!: Compute<number>;
        const r = c.root((r) => {
            r.effect((cx) => {
                const x = cx.get(a);
                made = cx.compute((c2) => c2.get(a) + c2.get(b));
                seen.push([x, cx.get(made), cx.get(a)]);
            });
        });
        c.set(a, 2);
        c.set(b, 5);
        expect(seen).toEqual([[1, 2, 1], [2, 3, 2], [2, 7, 2]]);
        expectIntegrity(made);
        c.dispose(r);
    });

    /**
     * BUG. Expected: the effect keeps its subscription to `a` and re-runs
     * on `a.set(3)` (runs 2 -> 3). Actual: runs stays 2, `a` was
     * dropped. Root cause: root() sets IDLE = true while its callback
     * runs (src/internal.js:4144-4145), so `x.get()` inside it takes the
     * top-level path and resets FENCE = SEED (src/internal.js:1969) in
     * the middle of the effect's run. `x`'s sweepDeps then no longer
     * sees the effect's stamp on `a` as a conflict
     * (src/internal.js:3343-3350) and overwrites it without saving it to
     * VSTACK, so the effect's patchDeps (src/internal.js:3252-3256) treats
     * `a` as unread and unsubscribes it.
     */
    test("nested root: .get() of a stale compute inside an effect keeps the effect's deps", () => {
        const gate = c.signal(false);
        const a = c.signal(1);
        const extra = c.signal(0);
        const x = c.compute((cx) => cx.get(a) * 10);
        let runs = 0;
        c.effect((cx) => {
            runs++;
            if (cx.get(gate)) {
                cx.get(extra);
            }
            cx.get(a);
            cx.root(() => {
                c.peek(x);
            });
        });
        c.batch(() => {
            c.set(gate, true);
            c.set(a, 2);
        });
        expect(runs).toBe(2);
        c.set(a, 3);
        expect(runs).toBe(3);
    });

});

describe("glitch freedom", () => {
    test("deep diamond: effect runs once per write and sees consistent values", () => {
        const s = c.signal(1);
        let layer = [s];
        for (let d = 0; d < 6; d++) {
            const next = [];
            for (let w = 0; w < 3; w++) {
                const ups = layer;
                next.push(c.compute((cx) => {
                    let t = 0;
                    for (const u of ups) {
                        t += cx.get(u);
                    }
                    return t;
                }));
            }
            layer = next;
        }
        const seen: number[][] = [];
        const tops = layer;
        c.effect((cx) => {
            seen.push(tops.map((t) => cx.get(t)));
        });
        /** Each layer multiplies by 3 (first by 1 since one upstream). */
        const expected = (v: number) => v * Math.pow(3, 5);
        c.set(s, 2);
        c.set(s, 3);
        expect(seen.length).toBe(3);
        for (let i = 0; i < 3; i++) {
            expect(seen[i]).toEqual([expected(i + 1), expected(i + 1), expected(i + 1)]);
        }
    });

    test("wide fan-out/fan-in of 100 computes: effect runs once with a consistent sum", () => {
        const s = c.signal(1);
        const mids = Array.from({ length: 100 }, (_, i) => c.compute((cx) => cx.get(s) + i));
        const total = c.compute((cx) => mids.reduce((acc, m) => acc + cx.get(m), 0));
        const seen: number[][] = [];
        c.effect((cx) => {
            seen.push([cx.get(s), cx.get(total)]);
        });
        c.set(s, 2);
        c.set(s, 5);
        const sum = (v: number) => 100 * v + 4950;
        expect(seen).toEqual([[1, sum(1)], [2, sum(2)], [5, sum(5)]]);
    });

    test("diamond where one branch absorbs the change runs the effect once", () => {
        const s = c.signal(1);
        const parity = c.compute((cx) => cx.get(s) % 2);
        const half = c.compute((cx) => Math.floor(cx.get(s) / 2));
        let runs = 0;
        const seen: number[][] = [];
        c.effect((cx) => {
            runs++;
            seen.push([cx.get(parity), cx.get(half)]);
        });
        c.set(s, 3);
        expect(runs).toBe(2);
        c.set(s, 5);
        expect(seen).toEqual([[1, 0], [1, 1], [1, 2]]);
        let parityRuns = 0;
        const p2 = c.compute((cx) => {
            parityRuns++;
            return cx.get(parity) * 10;
        });
        c.effect((cx) => {
            cx.get(p2);
        });
        c.set(s, 7);
        expect(parityRuns).toBe(1);
    });

    test("multi-dep pending scan resumes correctly when only the last dep changed", () => {
        const s = c.signal(0);
        const thresholds = [100, 200, 300, 400, 5];
        const flags = thresholds.map((t) => c.compute((cx) => cx.get(s) >= t));
        let topRuns = 0;
        const top = c.compute((cx) => {
            topRuns++;
            return flags.map((f) => (cx.get(f) ? 1 : 0)).join("");
        });
        const seen: string[] = [];
        c.effect((cx) => {
            seen.push(cx.get(top));
        });
        c.set(s, 1);
        expect(topRuns).toBe(1);
        c.set(s, 6);
        expect(seen).toEqual(["00000", "00001"]);
        c.set(s, 250);
        expect(seen).toEqual(["00000", "00001", "11001"]);
        c.set(s, 260);
        expect(topRuns).toBe(3);
    });

    /**
     * 2,000 deep: the pull through checkRun is iterative, but a write
     * marks the chain by recursion, which overflows V8's default stack
     * past about 3,500 computes (see README › Limitations).
     */
    test("2000-deep pending chain propagates through the iterative checkRun", () => {
        const s = c.signal(0);
        let prev = c.compute((cx) => cx.get(s) % 2);
        for (let i = 0; i < 2000; i++) {
            const up = prev;
            prev = c.compute((cx) => cx.get(up) + 1);
        }
        const last = prev;
        const seen: number[] = [];
        c.effect((cx) => {
            seen.push(cx.get(last));
        });
        c.set(s, 2);
        expect(seen).toEqual([2000]);
        c.set(s, 3);
        expect(seen).toEqual([2000, 2001]);
    });
});

describe("lazy pull", () => {
    test("compute that gains and loses an observer keeps working lazily", () => {
        const s = c.signal(1);
        let runs = 0;
        const x = c.compute((cx) => {
            runs++;
            return cx.get(s) + 1;
        });
        const seen: number[] = [];
        const e = c.effect((cx) => {
            seen.push(cx.get(x));
        });
        c.set(s, 2);
        expect(seen).toEqual([2, 3]);
        c.dispose(e);
        const r = runs;
        c.set(s, 3);
        c.set(s, 4);
        expect(runs).toBe(r);
        expect(c.peek(x)).toBe(5);
        const e2 = c.effect((cx) => {
            seen.push(cx.get(x));
        });
        c.set(s, 5);
        expect(seen).toEqual([2, 3, 5, 6]);
        c.dispose(e2);
    });

    test("pulling a pending compute whose upstream absorbed the change does not re-run it", () => {
        const s = c.signal(2);
        const isEven = c.compute((cx) => cx.get(s) % 2 === 0);
        let runs = 0;
        const label = c.compute((cx) => {
            runs++;
            return cx.get(isEven) ? "even" : "odd";
        });
        expect(c.peek(label)).toBe("even");
        c.set(s, 4);
        c.set(s, 6);
        expect(c.peek(label)).toBe("even");
        expect(runs).toBe(1);
        c.set(s, 7);
        expect(c.peek(label)).toBe("odd");
        expect(runs).toBe(2);
    });

    test("compute stale since it lost its observer is refreshed when an effect re-reads it", () => {
        const s = c.signal(1);
        const x = c.compute((cx) => cx.get(s) * 3);
        const show = c.signal(true);
        const seen: (number | null)[] = [];
        c.effect((cx) => {
            seen.push(cx.get(show) ? cx.get(x) : null);
        });
        c.set(show, false);
        c.set(s, 2);
        c.set(s, 3);
        c.set(show, true);
        expect(seen).toEqual([3, null, 9]);
    });
});

describe("cycles", () => {
    test("a compute reading itself stores an ILLEGAL_READ error", () => {
        let self!: Compute<number>;
        const s = c.signal(0);
        self = c.compute((cx) => {
            if (cx.get(s) > 0) {
                return cx.get(self);
            }
            return 1;
        });
        expect(c.peek(self)).toBe(1);
        c.set(s, 1);
        const v = c.peek(self);
        expect(self.is(Status.Error)).toBe(true);
        expect((v as Defect).type).toBe(Defect.Panic);
        expect((v as Defect<Error>).error.message).toBe("Cannot read a disposed node or yourself");
    });

    /**
     * BUG. Expected: pulling a node of a cycle terminates (with a value
     * or an error). Actual: the process spins forever. Root cause: in
     * checkRun's fast descent (src/internal.js:3490-3500), `a._dep1 === b`
     * and `b._dep1 === a` are both PENDING-only, so the loop descends
     * a -> b -> a -> ... pushing onto CSTACK without bound. Run in a
     * child process with a timeout so the suite still terminates.
     */
    test("a cycle between pending computes does not hang checkRun", () => {
        const url = new URL("../../src/index.js", import.meta.url).href;
        const code = `
            import { c } from ${JSON.stringify(url)};
            const s = c.signal(0);
            const s2 = c.signal(0);
            const x = c.compute((cx) => cx.get(s));
            const y = c.compute((cx) => cx.get(s2));
            let b = null;
            let mode = 0;
            const a = c.compute((cx) => mode === 0 ? cx.get(x) : cx.get(b) + cx.get(y));
            b = c.compute((cx) => cx.get(a) + 1);
            c.peek(a); c.peek(b);
            mode = 1;
            c.set(s, 1);
            c.peek(a); c.peek(b);
            c.set(s2, 1);
            c.peek(a);
            console.log("terminated");
        `;
        const args = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" ? ["-e", code] : ["--input-type=module", "-e", code];
        const res = spawnSync(process.execPath, args, { timeout: 4000, encoding: "utf8" });
        const timedOut = res.error !== void 0 || res.signal !== null;
        expect(timedOut).toBe(false);
    });
});

describeSrc("options", () => {
    test("STABLE: deps come from the first run only", () => {
        const flag = c.signal(false);
        const a = c.signal(1);
        let runs = 0;
        const x = c.compute((cx) => {
            runs++;
            return cx.get(flag) ? cx.get(a) : -1;
        }, void 0, Mode.Stable);
        const seen: number[] = [];
        c.effect((cx) => {
            seen.push(cx.get(x));
        });
        c.set(flag, true);
        expect(seen).toEqual([-1, 1]);
        c.set(a, 2);
        expect(seen).toEqual([-1, 1]);
        expect(runs).toBe(2);
        c.set(flag, false);
        c.set(flag, true);
        expect(seen).toEqual([-1, 1, -1, 2]);
    });

    /**
     * BUG (medium). Expected: "stable() ... freezes the dependencies in
     * place" (README), so an effect that calls stable() on a later run
     * keeps `b`, which it read in every run. Actual: `b` is dropped and
     * `b.set(5)` no longer re-runs it. Root cause: stable() flips
     * FLAG_STABLE mid-run (src/internal.js:1033), so later reads take
     * the untracked branch in val() (src/internal.js:463-468) and keep
     * their sweep stamp; patchDeps (src/internal.js:3224, 3252) then
     * treats them as unread and unsubscribes them.
     */
    /**
     * BUG. Expected (README "Callback (resolve, reject)" example:
     * `c.effect(outgoing, (msg) => ws.send(msg), LAZY)` "LAZY
     * skips the initial run, so it only fires when outgoing actually
     * changes"): a bound effect with LAZY does not run on creation.
     * Actual: it runs immediately ([1, 2]). Root cause: effect() calls
     * startEffect(node) unconditionally (src/internal.js:2890), unlike
     * compute() which checks FLAG_DEFER (src/internal.js:2809).
     */
    test("bound effect with LAZY skips its initial run", () => {
        const s = c.signal(1);
        const seen: number[] = [];
        c.effect(s, (v) => {
            seen.push(v);
        }, Mode.Lazy);
        expect(seen).toEqual([]);
        c.set(s, 2);
        expect(seen).toEqual([2]);
    });

    test("LAZY compute pulled first by an effect then tracks updates", () => {
        const s = c.signal(1);
        let runs = 0;
        const x = c.compute(s, (v) => {
            runs++;
            return v * 2;
        }, void 0, Mode.Lazy);
        c.set(s, 2);
        expect(runs).toBe(0);
        const seen: number[] = [];
        c.effect((cx) => {
            seen.push(cx.get(x));
        });
        c.set(s, 3);
        expect(seen).toEqual([4, 6]);
        expect(runs).toBe(2);
    });






    /**
     * BUG. Expected: an eager compute that recomputes to the same value
     * (1 -> 1) does not re-run its downstream effect, like a lazy compute.
     * Actual: the effect runs again (runs 2). Root cause:
     * Compute._receive for sync eager nodes marks subscribers FLAG_STALE
     * before recomputing (src/internal.js:2491-2494), and flushEffects
     * runs any STALE effect without a ctime check
     * (src/internal.js:4238-4240).
     */
    test("EAGER: recomputing to the same value does not re-run downstream effects", () => {
        const s = c.signal(1);
        const parity = c.compute((cx) => cx.get(s) % 2, void 0, Mode.Eager);
        let runs = 0;
        c.effect((cx) => {
            cx.get(parity);
            runs++;
        });
        c.set(s, 3);
        expect(runs).toBe(1);
    });

    /**
     * BUG. Expected: when the lazy upstream absorbs the change, the
     * eager compute is not even re-run and the effect does not run.
     * Actual: the effect runs (runs 2) although `eg` is still 10. Root
     * cause: the eager compute is only PENDING, but Compute._receive
     * notifies its subscribers with FLAG_STALE anyway
     * (src/internal.js:2491-2494).
     */
    test("EAGER: upstream compute absorbs the change, downstream effect stays idle", () => {
        const s = c.signal(1);
        const par = c.compute((cx) => cx.get(s) % 2);
        let egRuns = 0;
        const eg = c.compute((cx) => {
            egRuns++;
            return cx.get(par) * 10;
        }, void 0, Mode.Eager);
        let runs = 0;
        c.effect((cx) => {
            cx.get(eg);
            runs++;
        });
        c.set(s, 3);
        expect(egRuns).toBe(1);
        expect(runs).toBe(1);
    });

    test("EAGER: eager compute without subscribers recomputes on every write", () => {
        const s = c.signal(1);
        let runs = 0;
        const eg = c.compute((cx) => {
            runs++;
            return cx.get(s);
        }, void 0, Mode.Eager);
        c.set(s, 2);
        c.set(s, 3);
        expect(runs).toBe(3);
        const lazy = c.compute((cx) => cx.get(s), void 0, Mode.Eager);
        let runs2 = 0;
        const eg2 = c.compute((cx) => {
            runs2++;
            return cx.get(lazy)! * 2;
        }, void 0, Mode.Eager);
        c.set(s, 4);
        expect(runs).toBe(4);
        expect(runs2).toBe(2);
        expect(eg2._value).toBe(8);
        expect(eg._value).toBe(4);
    });

    test("c.equal(false) forces a re-check downstream, but an unchanged middle stops it", () => {
        const s = c.signal(1);
        const top = c.compute((cx) => {
            cx.get(s);
            cx.equal(false);
            return 42;
        });
        let midRuns = 0;
        const mid = c.compute((cx) => {
            midRuns++;
            return cx.get(top) > 0;
        });
        let direct = 0;
        let viaMid = 0;
        c.effect((cx) => {
            cx.get(top);
            direct++;
        });
        c.effect((cx) => {
            cx.get(mid);
            viaMid++;
        });
        c.set(s, 2);
        expect(direct).toBe(2);
        expect(midRuns).toBe(2);
        expect(viaMid).toBe(1);
    });

});

describe("nested creation and disposed deps", () => {
    test("owned compute is disposed on re-run; reading the old one throws ILLEGAL_READ", () => {
        const s = c.signal(1);
        const computes: Compute<number>[] = [];
        const app = c.root((r) => {
            r.effect((cx) => {
                const local = cx.signal(cx.get(s) * 10);
                const x = cx.compute((c2) => c2.get(local) + 1);
                computes.push(x);
                cx.get(x);
            });
        });
        c.set(s, 2);
        expect(computes.length).toBe(2);
        expect(computes[0].is(Status.Disposed)).toBe(true);
        expect(c.peek(computes[1])).toBe(21);
        let caught = null;
        const reader = c.compute((cx) => {
            try {
                cx.get(computes[0]);
            } catch (e) {
                caught = e.message;
            }
            return 0;
        });
        c.peek(reader);
        expect(caught).toBe("Cannot read a disposed node or yourself");
        c.dispose(app);
    });

    test("an effect whose dep was disposed stops reacting and re-reading it throws", () => {
        let a!: Compute<number>;
        const other = c.root((r) => {
            a = r.compute(() => 1);
        });
        const b = c.signal(1);
        const errors: string[] = [];
        let runs = 0;
        const app = c.root((r) => {
            r.recover((err) => {
                errors.push((err.error as Error).message);
                return true;
            });
            r.effect((cx) => {
                runs++;
                cx.get(a);
                cx.get(b);
            });
        });
        c.dispose(other);
        expect(runs).toBe(1);
        c.set(b, 2);
        expect(runs).toBe(2);
        expect(errors).toEqual(["Cannot read a disposed node or yourself"]);
        c.dispose(app);
    });

    /**
     * BUG. Expected: every c.get() of a compute in error state throws.
     * Actual: the first read throws, the second read in the same run
     * returns the { error, type } POJO as if it were a value. Root
     * cause: the "already read this run" fast path in val()
     * (src/internal.js:457-459) returns `sender._value` before the
     * FLAG_ERROR check (src/internal.js:475-477).
     */
    test("reading the same errored compute twice in one run throws both times", () => {
        const bad = c.compute(() => {
            throw new Error("boom");
        });
        const r = c.compute((cx) => {
            const out = [];
            for (let i = 0; i < 2; i++) {
                try {
                    cx.get(bad);
                    out.push("value");
                } catch (e) {
                    out.push("threw");
                }
            }
            return out;
        });
        expect(c.peek(r)).toEqual(["threw", "threw"]);
    });

    test("effect that recovered from a compute error re-runs when the compute recovers", () => {
        const s = c.signal(1);
        const x = c.compute((cx) => {
            const v = cx.get(s);
            if (v < 0) {
                throw "negative";
            }
            return v;
        });
        const seen: number[] = [];
        const errors = [];
        const app = c.root((r) => {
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
        /** The compute's PANIC reaches the effect re-wrapped as FATAL, see
         *  the REFUSE propagation test above for the root cause. */
        expect(errors.length).toBe(1);
        c.dispose(app);
    });

    test("effect created in an effect reads a signal created in the same run", () => {
        const outer = c.signal(1);
        const seen: unknown[] = [];
        let local!: Signal<number>;
        const app = c.root((r) => {
            r.effect((cx) => {
                const n = cx.get(outer);
                local = cx.signal(n * 100);
                cx.effect((c2) => {
                    seen.push(c2.get(local));
                });
            });
        });
        c.set(local, 101);
        c.set(outer, 2);
        c.set(local, 201);
        expect(seen).toEqual([100, 101, 200, 201]);
        c.dispose(app);
    });
});

describeSrc("subscriber bookkeeping", () => {
    test("disposing 40 of 50 subscribers: only the live ones run, subs compacted", () => {
        const s = c.signal(0);
        const runs = new Array(50).fill(0);
        const effects = [];
        for (let i = 0; i < 50; i++) {
            effects.push(c.effect((cx) => {
                cx.get(s);
                runs[i]++;
            }));
        }
        for (let i = 0; i < 50; i++) {
            if (i % 5 !== 0) {
                c.dispose(effects[i]);
            }
        }
        c.set(s, 1);
        for (let i = 0; i < 50; i++) {
            expect(runs[i]).toBe(i % 5 === 0 ? 2 : 1);
        }
        let live = s._sub1 !== null ? 1 : 0;
        const subs = s._subs || [];
        for (let i = 0; i < subs.length; i += 2) {
            if (!((subs[i] as ReceiverFields)._flag & FLAG_DISPOSED)) {
                live++;
            }
        }
        expect(live).toBe(10);
        expect(subs.length / 2 + (s._sub1 !== null ? 1 : 0)).toBe(10);
    });

    test("an effect disposing a sibling of the same signal: the sibling stops by the next write", () => {
        const s = c.signal(0);
        let victim!: Effect;
        let victimRuns = 0;
        c.effect((cx) => {
            if (cx.get(s) > 0) {
                cx.dispose(victim);
            }
        });
        victim = c.effect((cx) => {
            cx.get(s);
            victimRuns++;
        });
        c.set(s, 1);
        const after = victimRuns;
        expect(victim.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(victimRuns).toBe(after);
    });

    test("an effect disposing itself mid-run does not run again", () => {
        const s = c.signal(0);
        let runs = 0;
        let self!: Effect;
        self = c.effect((cx) => {
            runs++;
            if (cx.get(s) === 1) {
                cx.dispose(self);
            }
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(runs).toBe(2);
        expect(self.is(Status.Disposed)).toBe(true);
    });

    test("subscriber dropped from _sub1 by dynamic switch gets the slot back cleanly", () => {
        const s = c.signal(0);
        const mode = c.signal(true);
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            if (cx.get(mode)) {
                cx.get(s);
            }
        });
        const other = c.effect((cx) => {
            cx.get(s);
        });
        c.set(mode, false);
        c.set(mode, true);
        expect(subCount(s, e)).toBe(1);
        expect(subCount(s, other)).toBe(1);
        const r = runs;
        c.set(s, 1);
        expect(runs).toBe(r + 1);
    });

});

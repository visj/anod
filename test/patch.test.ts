import { describe, describeSrc, test, expect } from "#test-runner";
import { c, Mode } from "#anod";
import type { Compute, Effect, Signal } from "#anod";
import type { Reader, ReceiverFields, SenderFields } from "#anod-internal";

/**
 * Tests for dynamic dep reconciliation (patchDeps) in compute() and
 * effect(). Drops at head/middle/tail, full replacement, shuffle, add
 * to end, splice, single<->many transitions, and chained re-runs.
 *
 * Invariants every test asserts via {@link verifyDepSet} +
 * {@link verifyIntegrity}:
 *   1. `_dep1` U `_deps` exactly equals the senders read in the last run.
 *   2. Every kept dep has a back-pointer (sub1/subs) to the node.
 *   3. Every dropped sender no longer has the node in its sub list.
 *   4. `_deps` is null iff the node has at most one dep: a pull then
 *      checks it with checkSingle.
 *   5. If the node has any deps, `_dep1` must be populated. Otherwise
 *      `checkRun` dereferences a null `_dep1`, and the `existingLen`
 *      formula `(depCount-1)*2` mis-accounts on the following re-run.
 */

function collectDeps(node: ReceiverFields) {
    const deps: SenderFields[] = [];
    if (node._dep1 !== null) {
        deps.push(node._dep1);
    }
    if (node._deps !== null) {
        for (let i = 0; i < node._deps.length; i += 2) {
            deps.push(node._deps[i] as SenderFields);
        }
    }
    return deps;
}

/** How many times `node` sits in `sender`'s subscriber list. */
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

function depSet(node: ReceiverFields) {
    return new Set(collectDeps(node));
}

function verifyDepSet(node: ReceiverFields, expected: SenderFields[]) {
    expect(depSet(node)).toEqual(new Set(expected));
}

/** Unique deps + back-pointer integrity + single-dep + dep1-populated invariant. */
function verifyIntegrity(node: ReceiverFields) {
    const deps = collectDeps(node);

    // No dep is listed twice.
    expect(new Set(deps).size).toBe(deps.length);

    // Every dep has the node listed exactly once in its sub registry
    // (ignoring disposed entries pending purge).
    for (const dep of deps) {
        expect(subCount(dep, node)).toBe(1);
    }

    // _deps null iff at most one dep.
    expect(node._deps === null).toBe(deps.length <= 1);

    // Invariant: if any deps, _dep1 must be populated.
    if (deps.length > 0) {
        expect(node._dep1).not.toBeNull();
    }
}

function verifyDropped(node: ReceiverFields, droppedSenders: SenderFields[]) {
    for (const sender of droppedSenders) {
        expect(sender._sub1).not.toBe(node);
        if (sender._subs !== null) {
            for (let i = 0; i < sender._subs.length; i += 2) {
                if (!((sender._subs[i] as ReceiverFields)._flag & 8)) {
                    expect(sender._subs[i]).not.toBe(node);
                }
            }
        }
    }
}

/**
 * Build a test harness: N signals, an externally-mutable mode, and the
 * node under test. The `pattern(mode, signals)` returns the list of
 * signal indices to read -- in order, so the caller controls dep1.
 *
 * To trigger a re-run we bump whichever signal is currently `_dep1`.
 */
function harness(kind: "compute" | "effect", pattern: (mode: string, signals: Signal<number>[]) => number[], n = 10) {
    const signals = Array.from({ length: n }, (_, i) => c.signal(i));
    let modeVar = 'A';
    let node!: Compute<void> | Effect;
    const fn = (cx: Reader) => {
        const idx = pattern(modeVar, signals);
        for (const i of idx) {
            cx.get(signals[i]);
        }
    };
    const r = c.root(r => {
        node = kind === 'compute' ? r.compute(fn) : r.effect(fn);
    });
    if (kind === 'compute') {
        c.peek(node as Compute<void>);
    }
    return {
        signals,
        node,
        root: r,
        setMode(next: string) {
            modeVar = next;
            /** Bumping dep1 is the most general way to force a re-run --
             *  even if dep1 is about to be dropped, the stale flag
             *  reaches the node first. */
            const trigger = node._dep1;
            if (trigger === null) {
                throw new Error("harness: no dep to bump; add a signal that stays read across modes");
            }
            /** The harness reads signals only. */
            c.set(trigger as Signal<number>, trigger._value + 1);
            if (kind === 'compute') {
                c.peek(node as Compute<void>);
            }
        },
    };
}

for (const kind of ['compute', 'effect'] as const) {
    describeSrc(`patchDeps via ${kind}()`, () => {
        test("no-op re-run: same deps, same order", () => {
            const h = harness(kind, (m, s) => [0, 1, 2]);
            verifyDepSet(h.node, [h.signals[0], h.signals[1], h.signals[2]]);
            verifyIntegrity(h.node);
            h.setMode('A2');
            verifyDepSet(h.node, [h.signals[0], h.signals[1], h.signals[2]]);
            verifyIntegrity(h.node);
        });

        test("drop dep1 with one dep remaining (promote path)", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1];
                }
                return [1];
            }, 3);
            expect(h.node._dep1).toBe(h.signals[0]);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[1]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0]]);
        });

        test("drop dep1 with multiple deps remaining (dep1 must be repopulated)", () => {
            /**
             * Setup: dep1 = s0, _deps = [s1, s2]. After dropping s0,
             * patchDeps currently leaves `_dep1 === null` with `_deps`
             * still holding s1 & s2 -- violating the invariant that
             * `checkRun` and `existingLen` both assume.
             */
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2];
                }
                return [1, 2];
            }, 4);
            expect(h.node._dep1).toBe(h.signals[0]);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[1], h.signals[2]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0]]);
        });

        test("drop dep1 then chain into another re-run (add a dep)", () => {
            /** Proves the invalid intermediate state from the previous
             *  test corrupts the next patchDeps call via the off-by-2
             *  `existingLen` formula. */
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2];
                }
                if (m === 'B') {
                    return [1, 2];
                }
                return [1, 2, 3];
            }, 5);
            h.setMode('B');
            verifyIntegrity(h.node);
            h.setMode('C');
            verifyDepSet(h.node, [h.signals[1], h.signals[2], h.signals[3]]);
            verifyIntegrity(h.node);
        });

        test("drop middle dep", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3];
                }
                return [0, 1, 3];
            }, 5);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[0], h.signals[1], h.signals[3]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[2]]);
        });

        test("drop last dep", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3];
                }
                return [0, 1, 2];
            }, 5);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[0], h.signals[1], h.signals[2]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[3]]);
        });

        test("drop all deps", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3];
                }
                return [];
            }, 5);
            h.setMode('B');
            verifyDepSet(h.node, []);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0], h.signals[1], h.signals[2], h.signals[3]]);
        });

        test("add a dep at the end", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1];
                }
                return [0, 1, 2];
            }, 5);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[0], h.signals[1], h.signals[2]]);
            verifyIntegrity(h.node);
        });

        test("add many deps at the end", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0];
                }
                return [0, 1, 2, 3, 4, 5, 6, 7];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, h.signals.slice(0, 8));
            verifyIntegrity(h.node);
        });

        test("splice new deps between existing", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2];
                }
                return [0, 5, 6, 7, 1, 2];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, [
                h.signals[0], h.signals[1], h.signals[2],
                h.signals[5], h.signals[6], h.signals[7],
            ]);
            verifyIntegrity(h.node);
        });

        test("replace all deps with new set (same size)", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2];
                }
                return [5, 6, 7];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[5], h.signals[6], h.signals[7]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0], h.signals[1], h.signals[2]]);
        });

        test("replace all deps with fewer deps", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3, 4];
                }
                return [5, 6];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[5], h.signals[6]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0], h.signals[1], h.signals[2], h.signals[3], h.signals[4]]);
        });

        test("replace all deps with more deps", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1];
                }
                return [5, 6, 7, 8, 9];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[5], h.signals[6], h.signals[7], h.signals[8], h.signals[9]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0], h.signals[1]]);
        });

        test("shuffle deps (same set, different read order)", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3];
                }
                return [3, 0, 2, 1];
            }, 5);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[0], h.signals[1], h.signals[2], h.signals[3]]);
            verifyIntegrity(h.node);
        });

        test("keep every other dep (0, 2, 4 of 0..5)", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3, 4, 5];
                }
                return [0, 2, 4];
            }, 7);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[0], h.signals[2], h.signals[4]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[1], h.signals[3], h.signals[5]]);
        });

        test("keep every other dep including dep1 drop", () => {
            /** dep1 = s0, drop s0, s2, s4. Keep s1, s3, s5. */
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3, 4, 5];
                }
                return [1, 3, 5];
            }, 7);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[1], h.signals[3], h.signals[5]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0], h.signals[2], h.signals[4]]);
        });

        test("transition many -> 1 -> many (_deps nulled and back)", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2, 3];
                }
                if (m === 'B') {
                    return [2];
                }
                return [4, 5, 6, 7];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[2]]);
            verifyIntegrity(h.node);
            expect(h.node._deps === null).toBe(true);
            h.setMode('C');
            verifyDepSet(h.node, h.signals.slice(4, 8));
            verifyIntegrity(h.node);
            expect(h.node._deps === null).toBe(false);
        });

        test("transition 2-dep <-> 1-dep", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1];
                }
                if (m === 'B') {
                    return [0];
                }
                return [0, 1];
            }, 3);
            verifyIntegrity(h.node);
            expect(h.node._deps === null).toBe(false);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[0]]);
            verifyIntegrity(h.node);
            expect(h.node._deps === null).toBe(true);
            h.setMode('C');
            verifyDepSet(h.node, [h.signals[0], h.signals[1]]);
            verifyIntegrity(h.node);
            expect(h.node._deps === null).toBe(false);
        });

        test("drop dep1, add new dep, keep others", () => {
            /** Setup: dep1 = s0, _deps = [s1, s2]. Re-run: drop s0, add
             *  s3 and s4. The new deps should fill dep1 + _deps cleanly. */
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2];
                }
                return [3, 1, 2, 4];
            }, 6);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[1], h.signals[2], h.signals[3], h.signals[4]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0]]);
        });

        test("three consecutive re-runs with different dep sets", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0, 1, 2];
                }
                if (m === 'B') {
                    return [2, 3, 4];
                }
                if (m === 'C') {
                    return [5];
                }
                return [0, 3, 5, 7];
            }, 10);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[2], h.signals[3], h.signals[4]]);
            verifyIntegrity(h.node);
            h.setMode('C');
            verifyDepSet(h.node, [h.signals[5]]);
            verifyIntegrity(h.node);
            h.setMode('D');
            verifyDepSet(h.node, [h.signals[0], h.signals[3], h.signals[5], h.signals[7]]);
            verifyIntegrity(h.node);
        });

        test("dep1 drop + simultaneous new deps (fill from new)", () => {
            const h = harness(kind, (m, s) => {
                if (m === 'A') {
                    return [0];
                }
                return [1, 2, 3];
            }, 5);
            h.setMode('B');
            verifyDepSet(h.node, [h.signals[1], h.signals[2], h.signals[3]]);
            verifyIntegrity(h.node);
            verifyDropped(h.node, [h.signals[0]]);
        });
    });
}

describe("patchDeps -- post-drop notify (checkRun must tolerate state)", () => {
    test("compute: re-notify after dep1 drop with multi-dep array", () => {
        /**
         * The failure mode: after a dep1-drop leaves `_dep1 === null`
         * with `_deps.length > 0`, the node is still subscribed to a
         * compute dep. When that compute goes PENDING, reading this
         * node in a non-IDLE context hits `checkRun`, which reads
         * `node._dep1._flag` directly -- NPE.
         */
        const sX = c.signal(1);
        const sY = c.signal(2);
        const cX = c.compute(cx => cx.get(sX));
        const cY = c.compute(cx => cx.get(sY));

        let mode = 'A';
        let test2!: Compute<void>;
        const r = c.root(r => {
            test2 = r.compute(cx => {
                if (mode === 'A') {
                    cx.get(sX);
                }
                cx.get(cX);
                cx.get(cY);
            });
            r.effect(cx => cx.get(test2));
        });

        mode = 'B';
        c.set(sX, 99); // Drops sX (was dep1). Leaves test2 in the buggy state.

        expect(() => c.set(sY, 123)).not.toThrow();
        c.dispose(r);
    });

    test("effect: re-notify after dep1 drop with multi-dep array", () => {
        const sX = c.signal(1);
        const sY = c.signal(2);
        const cX = c.compute(cx => cx.get(sX));
        const cY = c.compute(cx => cx.get(sY));

        let mode = 'A';
        const r = c.root(r => {
            r.effect(cx => {
                if (mode === 'A') {
                    cx.get(sX);
                }
                cx.get(cX);
                cx.get(cY);
            });
        });

        mode = 'B';
        c.set(sX, 99);
        expect(() => c.set(sY, 123)).not.toThrow();
        c.dispose(r);
    });
    test("a compute that stops reading its only dep, a compute with other readers, survives later writes", () => {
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
});

describeSrc("a sender's subscriber list follows dynamic deps", () => {
    test("a reader in `_subs` toggling its dep on and off 20 times keeps one entry", () => {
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

    test("a reader dropped from `_sub1` while another joins gets back one entry, and runs on the next write", () => {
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
        expect(collectDeps(e).length).toBe(2);
        verifyDepSet(e, [s, x]);
        verifyIntegrity(e);
        c.set(s, 2);
        expect(runs).toBe(2);
        verifyIntegrity(e);
        expect(subCount(s, x)).toBe(1);
    });
});

/**
 * A run that pulls a stale compute, or creates one, nests another run
 * inside it. When both read the same sender, each keeps exact deps.
 */
describeSrc("deps of a run that pulls or creates other nodes", () => {
    test("an effect that reads a signal, pulls a stale compute of it and reads it again keeps exact deps while its dep set changes", () => {
        const a = c.signal(1);
        const gate = c.signal(false);
        const extra = c.signal(0);
        const inner = c.compute((cx) => cx.get(a) + 100);
        const seen: number[][] = [];
        const e = c.effect((cx) => {
            const x = cx.get(a);
            if (cx.get(gate)) {
                cx.get(extra);
            }
            const y = cx.get(inner);
            seen.push([x, y, cx.get(a)]);
        });
        /** `a` and the dep set change in one run. */
        c.batch(() => {
            c.set(a, 2);
            c.set(gate, true);
        });
        expect(seen[seen.length - 1]).toEqual([2, 102, 2]);
        verifyIntegrity(e);
        verifyIntegrity(inner);
        c.set(a, 3);
        expect(seen[seen.length - 1]).toEqual([3, 103, 3]);
        c.set(gate, false);
        c.set(a, 4);
        expect(seen[seen.length - 1]).toEqual([4, 104, 4]);
        verifyIntegrity(e);
        verifyDepSet(e, [a, gate, inner]);
    });

    test("sibling computes that read shared deps in opposite orders, pulled between the outer run's reads", () => {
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
        verifyIntegrity(e);
        verifyIntegrity(left);
        verifyIntegrity(right);
    });

    test("a LAZY compute first run inside an effect that already read one of its deps tracks its own deps", () => {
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
        verifyIntegrity(e);
        verifyIntegrity(lazy);
        verifyDepSet(e, [a, lazy]);
    });

    test("a compute created in an effect's run that reads a dep the effect already read", () => {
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
        verifyIntegrity(made);
        c.dispose(r);
    });
});

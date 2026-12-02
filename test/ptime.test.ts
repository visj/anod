import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";
import type { ReadonlySignal } from "#anod";

/**
 * Tests exploring whether _ptime is necessary when the library
 * is used correctly (dynamic nodes for dynamic deps, stable
 * nodes only for fixed dep sets).
 *
 * Key insight: with correct usage, compute flags are always
 * either cleared (by being pulled) or irrelevant (subscriber
 * was pruned). These tests attempt to find a counterexample.
 */

describe("ptime guard: correct usage patterns", () => {

    describe("dynamic effect with conditional deps", () => {

        test("dynamic effect drops dep when not read, re-adds when read again", () => {
            /**
             * effect() re-tracks deps each run. When it stops reading comp,
             * pruneDeps unsubscribes. comp's leftover STALE is irrelevant
             * because comp has no subscriber.
             */
            const s_gate = c.signal(true);
            const s_data = c.signal(0);
            const comp = c.compute(r => r.get(s_data) + 1);

            let effectRuns = 0;
            let lastVal = -1;
            c.effect(r => {
                effectRuns++;
                if (r.get(s_gate)) {
                    lastVal = r.get(comp);
                } else {
                    lastVal = -1;
                }
            });
            expect(effectRuns).toBe(1);
            expect(lastVal).toBe(1);

            /** Gate off + data change: effect drops comp as dep */
            c.batch(() => {
                c.set(s_gate, false);
                c.set(s_data, 1);
            });
            expect(effectRuns).toBe(2);
            expect(lastVal).toBe(-1);

            /**
             * comp has leftover STALE but no subscribers (pruned).
             * Changing s_data does NOT trigger the effect -- correct
             * because the effect no longer depends on comp.
             */
            c.set(s_data, 2);
            expect(effectRuns).toBe(2);

            /** Gate back on: effect re-subscribes to comp, pulls it fresh */
            c.set(s_gate, true);
            expect(effectRuns).toBe(3);
            expect(lastVal).toBe(3);
        });

        test("dynamic effect always pulls compute when reading it", () => {
            const s = c.signal(0);
            const comp = c.compute(r => r.get(s) + 1);

            let effectRuns = 0;
            let lastVal = 0;
            c.effect(r => {
                effectRuns++;
                lastVal = r.get(comp);
            });
            expect(effectRuns).toBe(1);
            expect(lastVal).toBe(1);

            c.set(s, 1);
            expect(effectRuns).toBe(2);
            expect(lastVal).toBe(2);

            c.set(s, 2);
            expect(effectRuns).toBe(3);
            expect(lastVal).toBe(3);
        });
    });

    describe("stable effect with fixed deps", () => {

        test("stable effect always reads all deps -- compute is always pulled", () => {
            const s = c.signal(0);
            const comp = c.compute(r => { return r.get(s) + 1; }, void 0, Mode.Stable);

            let effectRuns = 0;
            let lastVal = 0;
            c.effect(r => {
                effectRuns++;
                lastVal = r.get(comp);
            }, Mode.Stable);
            expect(effectRuns).toBe(1);
            expect(lastVal).toBe(1);

            c.set(s, 1);
            expect(effectRuns).toBe(2);
            expect(lastVal).toBe(2);

            c.set(s, 2);
            expect(effectRuns).toBe(3);
            expect(lastVal).toBe(3);
        });

        test("stable effect with two deps always pulls both", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(10);
            const c1 = c.compute(r => { return r.get(s1) + 1; }, void 0, Mode.Stable);
            const c2 = c.compute(r => { return r.get(s2) + 1; }, void 0, Mode.Stable);

            let effectRuns = 0;
            let lastVal = 0;
            c.effect(r => {
                effectRuns++;
                lastVal = r.get(c1)! + r.get(c2)!;
            }, Mode.Stable);
            expect(effectRuns).toBe(1);
            expect(lastVal).toBe(12);

            c.set(s1, 1);
            expect(effectRuns).toBe(2);
            expect(lastVal).toBe(13);

            c.set(s2, 20);
            expect(effectRuns).toBe(3);
            expect(lastVal).toBe(23);
        });
    });

    describe("diamond topologies", () => {

        test("diamond: both arms stale in same round", () => {
            const s = c.signal(0);
            const left = c.compute(r => { return r.get(s) + 1; }, void 0, Mode.Stable);
            const right = c.compute(r => { return r.get(s) * 10; }, void 0, Mode.Stable);
            const join = c.compute(r => { return r.get(left)! + r.get(right)!; }, void 0, Mode.Stable);

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(join);
            });
            expect(effectRuns).toBe(1);
            expect(c.peek(join)).toBe(1);

            c.set(s, 1);
            expect(effectRuns).toBe(2);
            expect(c.peek(join)).toBe(12);

            c.set(s, 2);
            expect(effectRuns).toBe(3);
            expect(c.peek(join)).toBe(23);
        });

        test("deep diamond with pending/stale split", () => {
            const s = c.signal(0);
            const a = c.compute(r => { return r.get(s) + 1; }, void 0, Mode.Stable);
            const b = c.compute(r => { return r.get(a)! + 1; }, void 0, Mode.Stable);
            const d = c.compute(r => { return r.get(a)! + r.get(b)!; }, void 0, Mode.Stable);

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(d);
            });
            expect(effectRuns).toBe(1);
            expect(c.peek(d)).toBe(3);

            c.set(s, 1);
            expect(effectRuns).toBe(2);
            expect(c.peek(d)).toBe(5);

            c.set(s, 2);
            expect(effectRuns).toBe(3);
            expect(c.peek(d)).toBe(7);
        });
    });

    describe("multi-round start() (effect writes to signal)", () => {

        test("effect writes signal, second round notifies same compute", () => {
            /**
             * C depends on both S1 and S2.
             * E reads C and conditionally writes S2.
             * Round 1: S1 changes -> C stale -> E runs -> pulls C -> clears.
             * E writes S2 -> round 2 -> C._setStale again.
             * C's flags were cleared in round 1 -> propagates correctly.
             */
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const comp = c.compute(r => r.get(s1) + r.get(s2));

            let effectRuns = 0;
            let lastVal = 0;
            c.effect(r => {
                effectRuns++;
                lastVal = r.get(comp);
                if (lastVal === 1 && r.peek(s2) === 0) {
                    r.set(s2, 10);
                }
            });
            expect(effectRuns).toBe(1);
            expect(lastVal).toBe(0);

            c.set(s1, 1);
            /**
             * Round 1: C = 1+0 = 1, E runs (effectRuns=2), writes S2=10
             * Round 2: S2 processes -> C._setStale -> C=1+10=11, E runs (effectRuns=3)
             */
            expect(lastVal).toBe(11);
            expect(effectRuns).toBe(3);
        });

        test("chain: effect writes signal feeding another effect", () => {
            const s = c.signal(0);
            const comp = c.compute(r => r.get(s) + 1);
            const s_out = c.signal(-1);

            c.effect(r => {
                r.set(s_out, r.get(comp));
            });

            let lastOut = 0;
            c.effect(r => {
                lastOut = r.get(s_out);
            });
            expect(lastOut).toBe(1);

            c.set(s, 1);
            expect(lastOut).toBe(2);

            c.set(s, 2);
            expect(lastOut).toBe(3);
        });
    });

    describe("absorb pattern (value unchanged)", () => {

        test("absorbing compute prevents unnecessary downstream work", () => {
            const s = c.signal(0);
            let c1Runs = 0;
            let c2Runs = 0;
            const c1 = c.compute(r => {
                c1Runs++;
                r.get(s);
                return 0;
            });
            const c2 = c.compute(r => {
                c2Runs++;
                return r.get(c1) + 1;
            });

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(c2);
            });

            c1Runs = 0;
            c2Runs = 0;
            effectRuns = 0;

            c.set(s, 1);
            /** c1 re-runs (dep changed) but returns same value -> c2 skips */
            expect(c1Runs).toBe(1);
            expect(c2Runs).toBe(0);
            expect(effectRuns).toBe(0);

            c.set(s, 2);
            expect(c1Runs).toBe(2);
            expect(c2Runs).toBe(0);
            expect(effectRuns).toBe(0);
        });
    });

    describe("lazy compute (no subscribers)", () => {

        test("compute with no subscribers: val() always returns correct value", () => {
            const s = c.signal(0);
            const comp = c.compute(r => r.get(s) + 1);
            expect(c.peek(comp)).toBe(1);

            c.set(s, 1);
            c.set(s, 2);
            c.set(s, 3);
            /** val() pulls regardless of flag state */
            expect(c.peek(comp)).toBe(4);
        });

        test("compute gains subscriber after being stale -- subscriber sees current value", () => {
            const s = c.signal(0);
            const comp = c.compute(r => r.get(s) + 1);
            expect(c.peek(comp)).toBe(1);

            /** comp gets STALE, no subscriber to pull it */
            c.set(s, 1);
            c.set(s, 2);

            /** Now subscribe -- effect creation reads comp.get() -> clears flags */
            let lastVal = 0;
            c.effect(r => {
                lastVal = r.get(comp);
            });
            expect(lastVal).toBe(3);

            /** Subsequent changes work normally */
            c.set(s, 3);
            expect(lastVal).toBe(4);
        });
    });

    describe("batch coalescing", () => {

        test("batch: two signals feeding same compute", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const comp = c.compute(r => r.get(s1) + r.get(s2));

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(comp);
            });
            effectRuns = 0;

            c.batch(() => {
                c.set(s1, 1);
                c.set(s2, 1);
            });
            /** Single run despite two signal changes */
            expect(effectRuns).toBe(1);
            expect(c.peek(comp)).toBe(2);
        });

        test("batch: same signal set twice, compute runs once", () => {
            const s = c.signal(0);
            const comp = c.compute(r => r.get(s) + 1);

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(comp);
            });
            effectRuns = 0;

            c.batch(() => {
                c.set(s, 1);
                c.set(s, 2);
            });
            expect(effectRuns).toBe(1);
            expect(c.peek(comp)).toBe(3);
        });
    });

    describe("deep chains", () => {

        test("20-deep chain propagates correctly across multiple updates", () => {
            const head = c.signal(0);
            let current: ReadonlySignal<number> = head;
            for (let i = 0; i < 20; i++) {
                let prev = current;
                current = c.compute(prev, val => val + 1);
            }

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(current);
            });
            effectRuns = 0;

            c.set(head, 1);
            expect(effectRuns).toBe(1);
            expect(c.peek(current)).toBe(21);

            c.set(head, 2);
            expect(effectRuns).toBe(2);
            expect(c.peek(current)).toBe(22);
        });

        test("deep absorb chain: only first node runs", () => {
            const head = c.signal(0);
            let c1Runs = 0;
            const c1 = c.compute(r => {
                c1Runs++;
                r.get(head);
                return 0;
            });
            const c2 = c.compute(c1, val => val + 1);
            const c3 = c.compute(c2, val => val + 1);
            const c4 = c.compute(c3, val => val + 1);

            let effectRuns = 0;
            c.effect(r => {
                effectRuns++;
                r.get(c4);
            });
            c1Runs = 0;
            effectRuns = 0;

            c.set(head, 1);
            expect(c1Runs).toBe(1);
            expect(effectRuns).toBe(0);
        });
    });
});

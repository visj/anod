import { describe, describeSrc, test, expect } from "#test-runner";
import { c, Mode } from "#anod";
import { TRACKING, FLAG_PENDING } from "#anod-internal";
import type { ReceiverFields } from "#anod-internal";
import type { Signal } from "#anod";

describe("compute", () => {
    test("returns initial value of wrapped function", () => {
        const c1 = c.compute(() => 1);
        expect(c.peek(c1)).toBe(1); // "Should compute initial value"
    });

    test("does not re-occur when read multiple times", () => {
        let count = 0;
        const c1 = c.compute(() => { count++; });

        c.peek(c1);
        c.peek(c1);
        c.peek(c1);
        expect(count).toBe(1);
    });

    describe("with a dependency on signal", () => {
        test("updates when data is set", () => {
            const s1 = c.signal(1);
            let count = 0;
            const c1 = c.compute(c => {
                count++;
                return c.get(s1);
            });

            c.set(s1, 2);
            expect(c.peek(c1)).toBe(2);
            expect(count).toBe(2);
        });

        test("does not update when data is merely read", () => {
            const s1 = c.signal(1);
            let count = 0;
            c.compute(c => {
                count++;
                return c.get(s1);
            });

            c.peek(s1);
            expect(count).toBe(1);
        });
    });

    describe("with changing dependencies", () => {
        const s1 = c.signal(true);
        const s2 = c.signal(1);
        const s3 = c.signal(2);
        let count = 0;

        const c1 = c.compute(c => {
            count++;
            return c.get(s1) ? c.get(s2) : c.get(s3);
        });

        c.peek(c1);
        count = 0;

        test("updates on active dependencies", () => {
            c.set(s2, 5);
            expect(c.peek(c1)).toBe(5);
            expect(count).toBe(1);
            count = 0;
        });

        test("does not update on inactive dependencies", () => {
            c.set(s3, 5);
            expect(count).toBe(0);
            expect(c.peek(c1)).toBe(5);
        });

        test("deactivates obsolete dependencies", () => {
            c.set(s1, false);
            count = 0;
            c.set(s2, 6);
            expect(count).toBe(0);
        });

        test("activates new dependencies", () => {
            c.set(s3, 7);
            expect(c.peek(c1)).toBe(7);
            expect(count).toBe(1);
        });
    });

    test("does not register dependency when creating signals inside compute", () => {
        let s1!: Signal<number>;
        let count = 0;

        const c1 = c.compute((c) => {
            count++;
            s1 = c.signal(1);
        });

        c.peek(c1);
        count = 0;
        c.set(s1, 2);

        c.peek(c1);
        expect(count).toBe(0);
    });

    test("returns undefined from void function", () => {
        const c1 = c.compute(() => {});
        expect(c.peek(c1)).toBeUndefined();
    });

    describe("with a dependency on a computation", () => {
        const s1 = c.signal(1);
        let countOne = 0;
        let countTwo = 0;

        const c1 = c.compute(c => {
            countOne++;
            return c.get(s1);
        });

        const c2 = c.compute(c => {
            countTwo++;
            return c.get(c1);
        });

        test("does not cause re-evaluation prematurely", () => {
            c.peek(c2);
            expect(countOne).toBe(1);
        });

        test("occurs when computation updates", () => {
            c.set(s1, 2);
            expect(c.peek(c2)).toBe(2);
            expect(countOne).toBe(2);
            expect(countTwo).toBe(2);
        });
    });

    describe("with converging dependencies", () => {
        test("propagates in topological order", () => {
            let order = "";
            const s1 = c.signal(0);

            const c1 = c.compute(c => { order += "c1"; return c.get(s1); });
            const c2 = c.compute(c => { order += "c2"; return c.get(s1); });
            const c3 = c.compute(c => { c.get(c1); c.get(c2); order += "c3"; });

            order = "";
            c.set(s1, 1);
            c.peek(c3);
            expect(order).toBe("c1c2c3"); // "Should execute strictly left-to-right topological order"
        });

        test("only propagates once with linear convergences", () => {
            const s1 = c.signal(0);
            const c1 = c.compute(c => c.get(s1));
            const c2 = c.compute(c => c.get(s1));
            const c3 = c.compute(c => c.get(s1));
            const c4 = c.compute(c => c.get(s1));
            const c5 = c.compute(c => c.get(s1));

            let count = 0;
            const c6 = c.compute(c => {
                count++;
                return (c.get(c1)) + (c.get(c2)) + (c.get(c3)) + (c.get(c4)) + (c.get(c5));
            });

            count = 0;
            c.set(s1, 1);
            c.peek(c6);
            expect(count).toBe(1); // "Converging nodes should only trigger the sink once"
        });
    });

    test("bound and unbound fns get prev, the seed first, and nothing after it", () => {
        const s1 = c.signal(1);
        const got: unknown[] = [];
        // @ts-expect-error: a compute takes no args; this pins that extra arguments are ignored
        c.compute((c, prev, ...rest) => { got.push(["u", prev, rest.length]); return "x"; }, "seed", 0, "A1");
        // @ts-expect-error: a compute takes no args; this pins that extra arguments are ignored
        c.compute(s1, (v, c, prev, ...rest) => { got.push(["b", v, prev, rest.length]); return "y"; }, "seed2", 0, "A2");
        expect(got).toEqual([["u", "seed", 0], ["b", 1, "seed2", 0]]);
    });

    test("c.version() grows with each run, of a compute and of an effect", () => {
        const s1 = c.signal(0);
        const computes: number[] = [];
        const effects: number[] = [];
        const c1 = c.compute(c => {
            c.get(s1);
            computes.push(c.version());
        });
        c.effect(c => {
            c.get(s1);
            effects.push(c.version());
        });
        c.set(s1, 1);
        c.peek(c1);
        c.set(s1, 2);
        c.peek(c1);
        expect(computes.length).toBe(3);
        expect(effects.length).toBe(3);
        for (let i = 1; i < 3; i++) {
            expect(computes[i]).toBeGreaterThan(computes[i - 1]);
            expect(effects[i]).toBeGreaterThan(effects[i - 1]);
        }
    });

    describe("laziness", () => {
        test("a chain with no reader does no work on writes, then runs each link once on read", () => {
            const s1 = c.signal(0);
            const runs = [0, 0, 0];
            const c1 = c.compute(c => { runs[0]++; return c.get(s1) + 1; });
            const c2 = c.compute(c => { runs[1]++; return c.get(c1) * 2; });
            const c3 = c.compute(c => { runs[2]++; return c.get(c2) - c.get(c1); });
            for (let i = 1; i <= 5; i++) {
                c.set(s1, i);
            }
            expect(runs).toEqual([1, 1, 1]);
            expect(c.peek(c3)).toBe(6);
            expect(runs).toEqual([2, 2, 2]);
            expect(c.peek(c3)).toBe(6);
            expect(runs).toEqual([2, 2, 2]);
        });

        test("a source that changes and changes back re-runs only the first link on read", () => {
            const s1 = c.signal(1);
            const runs = [0, 0];
            const c1 = c.compute(c => { runs[0]++; return c.get(s1) * 2; });
            const c2 = c.compute(c => { runs[1]++; return c.get(c1) + 1; });
            c.set(s1, 2);
            c.set(s1, 1);
            expect(c.peek(c2)).toBe(3);
            expect(runs).toEqual([2, 1]);
        });

        test("get() of a middle link leaves the links below it stale, and they catch up on their own read", () => {
            const s1 = c.signal(1);
            const runs = [0, 0];
            const c1 = c.compute(c => { runs[0]++; return c.get(s1) + 1; });
            const c2 = c.compute(c => { runs[1]++; return c.get(c1) * 10; });
            c.set(s1, 5);
            expect(c.peek(c1)).toBe(6);
            expect(runs).toEqual([2, 1]);
            expect(c.peek(c2)).toBe(60);
            expect(runs).toEqual([2, 2]);
        });

        test("a compute left pending by an unchanged pull still passes later changes on", () => {
            const s1 = c.signal(0);
            const seen: number[] = [];
            const c1 = c.compute(c => c.get(s1) % 2);
            const c2 = c.compute(c => c.get(c1) + 100);
            c.peek(c2);
            c.set(s1, 2);
            c.peek(c2);
            c.effect(c2, v => { seen.push(v); }, Mode.Lazy);
            c.set(s1, 3);
            c.set(s1, 5);
            c.set(s1, 4);
            expect(seen).toEqual([101, 100]);
        });
    });

    describe("glitch freedom", () => {
        test("a five-node diamond: each node runs once per write, and the effect sees one consistent state", () => {
            const s1 = c.signal(1);
            const runs = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 };
            const seen: number[][] = [];
            const a = c.compute(c => { runs.a++; return c.get(s1) + 1; });
            const b = c.compute(c => { runs.b++; return c.get(s1) * 2; });
            const c1 = c.compute(c => { runs.c++; return c.get(s1) * 3; });
            const d = c.compute(c => { runs.d++; return c.get(a) + c.get(b); });
            const e = c.compute(c => { runs.e++; return c.get(b) + c.get(c1); });
            const f = c.compute(c => { runs.f++; return [c.get(d), c.get(e), c.get(s1)]; });
            c.effect(c => { seen.push(c.get(f)); });
            c.set(s1, 2);
            c.set(s1, 3);
            expect(seen).toEqual([[4, 5, 1], [7, 10, 2], [10, 15, 3]]);
            expect(runs).toEqual({ a: 3, b: 3, c: 3, d: 3, e: 3, f: 3 });
        });

        test("a deep diamond with a branch that cuts off: the reader runs once per write, with the other branch's new value", () => {
            const s1 = c.signal(0);
            const parity = c.compute(c => c.get(s1) % 2);
            const tens = c.compute(c => c.get(parity) * 10);
            const direct = c.compute(c => c.get(s1));
            let runs = 0;
            const seen: number[] = [];
            c.effect(c => {
                runs++;
                seen.push(c.get(tens) + c.get(direct));
            });
            c.set(s1, 2);
            c.set(s1, 3);
            expect(seen).toEqual([0, 2, 13]);
            expect(runs).toBe(3);
        });

        test("an effect over a signal and a compute of it never sees a stale compute, whichever it reads first", () => {
            const s1 = c.signal(1);
            const seen: (number[] | (string | number)[])[] = [];
            const sq = c.compute(c => c.get(s1) * c.get(s1));
            c.effect(c => { seen.push([c.get(s1), c.get(sq)]); });
            c.effect(c => { seen.push(["rev", c.get(sq), c.get(s1)]); });
            c.set(s1, 3);
            expect(seen).toEqual([[1, 1], ["rev", 1, 1], [3, 9], ["rev", 9, 3]]);
        });

        test("a compute over five pending computes, of which only the last changed, runs once", () => {
            const s1 = c.signal(0);
            const flags = [100, 200, 300, 400, 5].map(t => c.compute(c => c.get(s1) >= t));
            let runs = 0;
            const top = c.compute(c => {
                runs++;
                return flags.map(f => (c.get(f) ? 1 : 0)).join("");
            });
            const seen: string[] = [];
            c.effect(c => { seen.push(c.get(top)); });
            c.set(s1, 1);
            expect(runs).toBe(1);
            c.set(s1, 6);
            expect(seen).toEqual(["00000", "00001"]);
            c.set(s1, 250);
            expect(seen).toEqual(["00000", "00001", "11001"]);
            c.set(s1, 260);
            expect(runs).toBe(3);
        });
    });

    describe("dependency tracking", () => {
        test("a dep read many times, or through c.get, c.loading and c.error, is one link", () => {
            const s1 = c.signal(1);
            let runs = 0;
            const c1 = c.compute(c => {
                runs++;
                c.loading(s1);
                c.error(s1);
                let sum = 0;
                for (let i = 0; i < 50; i++) {
                    sum += c.get(s1);
                }
                return sum;
            });
            c.effect(c => { c.get(c1); });
            c.set(s1, 2);
            expect(runs).toBe(2);
            expect(c.peek(c1)).toBe(100);
        });

        test("deps read in a different order and number each run all keep notifying", () => {
            const sigs = [c.signal(0), c.signal(0), c.signal(0), c.signal(0), c.signal(0)];
            const order = c.signal([0, 1, 2]);
            let runs = 0;
            const sum = c.compute(c => {
                runs++;
                let t = 0;
                for (const i of c.get(order)) {
                    t += c.get(sigs[i]);
                }
                return t;
            });
            c.effect(sum, () => { });
            const orders = [[2, 1, 0], [1], [4, 3, 2, 1, 0], [3], [0, 4], [] as number[], [2, 0, 4, 1]];
            for (const o of orders) {
                c.set(order, o);
                for (let i = 0; i < 5; i++) {
                    const before = runs;
                    c.set(sigs[i], c.peek(sigs[i]) + 1);
                    expect([o.join(","), i, runs - before]).toEqual([o.join(","), i, o.includes(i) ? 1 : 0]);
                }
                expect(c.peek(sum)).toBe(o.reduce((t, i) => t + c.peek(sigs[i]), 0));
            }
        });

        test("a compute reading the first n of 60 signals follows n = 60, 5, 0, 40, 60", () => {
            const sigs: Signal<number>[] = [];
            for (let i = 0; i < 60; i++) {
                sigs.push(c.signal(i));
            }
            const n = c.signal(60);
            let runs = 0;
            const sum = c.compute(c => {
                runs++;
                let t = 0;
                for (let i = 0; i < c.get(n); i++) {
                    t += c.get(sigs[i]);
                }
                return t;
            });
            c.effect(sum, () => { });
            for (const size of [60, 5, 0, 40, 60]) {
                c.set(n, size);
                for (let i = 0; i < 60; i += 7) {
                    const before = runs;
                    c.set(sigs[i], c.peek(sigs[i]) + 1);
                    expect([size, i, runs - before]).toEqual([size, i, i < size ? 1 : 0]);
                }
                let want = 0;
                for (let i = 0; i < size; i++) {
                    want += c.peek(sigs[i]);
                }
                expect(c.peek(sum)).toBe(want);
            }
        });

        test("one reader dropping a shared compute leaves the other reader subscribed", () => {
            const s1 = c.signal(1);
            const use = c.signal(true);
            const seen: number[] = [];
            const shared = c.compute(c => c.get(s1) * 2);
            c.effect(c => {
                if (c.get(use)) {
                    c.get(shared);
                }
            });
            c.effect(shared, v => { seen.push(v); });
            c.set(use, false);
            c.set(s1, 2);
            c.set(s1, 3);
            expect(seen).toEqual([2, 4, 6]);
        });

        test("a signal shared by many readers that come and go notifies exactly the current ones", () => {
            const s1 = c.signal(0);
            const gates: Signal<boolean>[] = [];
            const runs: number[] = [];
            for (let i = 0; i < 30; i++) {
                gates.push(c.signal(false));
                runs.push(0);
                c.effect(c => {
                    if (c.get(gates[i])) {
                        c.get(s1);
                    }
                    runs[i]++;
                });
            }
            for (let step = 0; step < 200; step++) {
                const i = (step * 7 + (step >> 3)) % 30;
                c.set(gates[i], !c.peek(gates[i]));
                const before = runs.slice();
                c.set(s1, c.peek(s1) + 1);
                for (let k = 0; k < 30; k++) {
                    expect(runs[k] - before[k]).toBe(c.peek(gates[k]) ? 1 : 0);
                }
            }
        });

        test("get() of another compute inside a run brings it up to date without subscribing", () => {
            const s1 = c.signal(1);
            const s2 = c.signal(1);
            const inner = c.compute(c => c.get(s2) * 100);
            let runs = 0;
            const c1 = c.compute(c => {
                runs++;
                return c.get(s1) + (c.peek(inner) as number);
            });
            c.effect(c => { c.get(c1); });
            c.set(s2, 2);
            expect(runs).toBe(1);
            c.set(s1, 2);
            expect(runs).toBe(2);
            expect(c.peek(c1)).toBe(202);
        });

        test("a run that throws keeps only the deps read before the throw", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            let runs = 0;
            const c1 = c.compute(c => {
                runs++;
                if (c.get(s1) === 1) {
                    throw "x";
                }
                return c.get(s2);
            });
            c.effect(c => { c.error(c1); });
            c.set(s1, 1);
            expect(runs).toBe(2);
            c.set(s2, 1);
            expect(runs).toBe(2);
            c.set(s1, 0);
            expect(runs).toBe(3);
            expect(c.peek(c1)).toBe(1);
        });

        test("a compute whose run read nothing, run again by c.refresh(), tracks what it reads now", () => {
            const s = c.signal(1);
            let on = false;
            const comp = c.compute((c) => (on ? c.get(s) * 10 : -1));
            expect(c.peek(comp)).toBe(-1);
            on = true;
            c.refresh(comp);
            expect(c.peek(comp)).toBe(10);
            const seen: number[] = [];
            const e = c.effect(comp, (v) => {
                seen.push(v);
            });
            c.set(s, 2);
            c.set(s, 3);
            expect(seen).toEqual([10, 20, 30]);
            c.dispose(e);
            c.dispose(comp);
        });
    });

    describe("LAZY", () => {
        test("runs on its first read, however often its deps changed before, with the seed as prev", () => {
            const s1 = c.signal(1);
            const prevs: number[] = [];
            const c1 = c.compute((c, prev) => {
                prevs.push(prev);
                return c.get(s1) + prev;
            }, 100, Mode.Lazy);
            for (let i = 2; i <= 5; i++) {
                c.set(s1, i);
            }
            expect(prevs).toEqual([]);
            expect(c.peek(c1)).toBe(105);
            c.set(s1, 6);
            expect(c.peek(c1)).toBe(111);
            expect(prevs).toEqual([100, 105]);
        });

        test("a bound LAZY compute runs on its first read, with the seed as prev", () => {
            const s1 = c.signal(1);
            let prev: unknown = "unset";
            let runs = 0;
            const c1 = c.compute<number, number | string>(s1, (v, c, p) => {
                runs++;
                prev = p;
                return v * 2;
            }, "S", Mode.Lazy);
            c.set(s1, 2);
            expect(runs).toBe(0);
            expect(c.peek(c1)).toBe(4);
            expect(prev).toBe("S");
        });

        test("a bound compute created over a LAZY compute pulls it", () => {
            const s1 = c.signal(2);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(s1); }, void 0, Mode.Lazy);
            const c2 = c.compute(c1, v => v! * 10);
            expect(runs).toBe(1);
            expect(c.peek(c2)).toBe(20);
        });

        test("refresh() of a LAZY compute never read leaves it for its first read", () => {
            const s1 = c.signal(3);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(s1); }, void 0, Mode.Lazy);
            c.refresh(c1);
            expect(runs).toBe(0);
            expect(c.peek(c1)).toBe(3);
            expect(runs).toBe(1);
        });
    });

    describe("EAGER", () => {
        test("with no readers, it runs on every change, once per batch", () => {
            const s1 = c.signal(1);
            const s2 = c.signal(2);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(s1) + c.get(s2); }, void 0, Mode.Eager);
            c.set(s1, 2);
            expect(runs).toBe(2);
            c.batch(() => {
                c.set(s1, 10);
                c.set(s2, 20);
                c.set(s1, 11);
            });
            expect(runs).toBe(3);
            expect(c.peek(c1)).toBe(31);
            expect(runs).toBe(3);
        });

        test("it runs only when a dep its last run read changes", () => {
            const flag = c.signal(true);
            const s1 = c.signal(1);
            const s2 = c.signal(2);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(flag) ? c.get(s1) : c.get(s2); }, void 0, Mode.Eager);
            c.set(s1, 10);
            expect(runs).toBe(2);
            c.set(flag, false);
            expect(runs).toBe(3);
            c.set(s1, 11);
            expect(runs).toBe(3);
            c.set(s2, 20);
            expect(runs).toBe(4);
            expect(c.peek(c1)).toBe(20);
        });

        test("over a lazy compute, it runs only when that compute changes", () => {
            const s1 = c.signal(2);
            let runs = 0;
            const sign = c.compute(c => Math.sign(c.get(s1)));
            c.compute(c => { runs++; return c.get(sign); }, void 0, Mode.Eager);
            c.set(s1, 3);
            c.set(s1, 4);
            expect(runs).toBe(1);
            c.set(s1, -1);
            expect(runs).toBe(2);
        });

        test("over a lazy compute that absorbs the change, neither it nor its readers run", () => {
            const s1 = c.signal(1);
            const parity = c.compute(c => c.get(s1) % 2);
            let runs = 0;
            let effects = 0;
            const c1 = c.compute(c => { runs++; return c.get(parity) * 10; }, void 0, Mode.Eager);
            c.effect(c => { c.get(c1); effects++; });
            c.set(s1, 3);
            expect([runs, effects]).toEqual([1, 1]);
        });

        test("over another EAGER compute, with no readers, both run on each change", () => {
            const s1 = c.signal(1);
            let runs1 = 0;
            let runs2 = 0;
            const c1 = c.compute(c => { runs1++; return c.get(s1); }, void 0, Mode.Eager);
            const c2 = c.compute(c => { runs2++; return c.get(c1) * 2; }, void 0, Mode.Eager);
            c.set(s1, 2);
            c.set(s1, 3);
            expect([runs1, runs2]).toEqual([3, 3]);
            expect(c.peek(c2)).toBe(6);
            expect(c.peek(c1)).toBe(3);
            expect([runs1, runs2]).toEqual([3, 3]);
        });

        test("when its value does not change, its readers do not run", () => {
            const s1 = c.signal(1);
            let runs = 0;
            let effects = 0;
            const parity = c.compute(c => { runs++; return c.get(s1) % 2; }, void 0, Mode.Eager);
            c.effect(parity, () => { effects++; });
            c.set(s1, 3);
            c.set(s1, 5);
            expect([runs, effects]).toEqual([3, 1]);
            c.set(s1, 6);
            expect([runs, effects]).toEqual([4, 2]);
        });

        test("a diamond of an EAGER and a lazy branch: the joining effect runs once, with both new", () => {
            const s1 = c.signal(1);
            const seen: number[][] = [];
            const e = c.compute(c => c.get(s1) + 1, void 0, Mode.Eager);
            const l = c.compute(c => c.get(s1) * 2);
            c.effect(c => { seen.push([c.get(s1), c.get(e), c.get(l)]); });
            c.set(s1, 5);
            expect(seen).toEqual([[1, 2, 2], [5, 6, 10]]);
        });

        test("a bound EAGER compute runs on each change of its dep, with no reader", () => {
            const s1 = c.signal(1);
            const seen: number[] = [];
            c.compute(s1, v => { seen.push(v); return v; }, void 0, Mode.Eager);
            c.set(s1, 2);
            c.set(s1, 2);
            c.set(s1, 3);
            expect(seen).toEqual([1, 2, 3]);
        });

        test("refresh() runs it at once", () => {
            let ext = 1;
            let runs = 0;
            const c1 = c.compute(() => { runs++; return ext; }, void 0, Mode.Eager);
            ext = 2;
            c.refresh(c1);
            expect(runs).toBe(2);
            const seen: number[] = [];
            c.effect(c => { seen.push(c.get(c1)); });
            ext = 3;
            c.refresh(c1);
            expect(seen).toEqual([2, 3]);
        });

        test("disposed, it no longer runs", () => {
            const s1 = c.signal(1);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(s1); }, void 0, Mode.Eager);
            c.dispose(c1);
            c.set(s1, 2);
            expect(runs).toBe(1);
        });

        test("EAGER | LAZY | STABLE: no first run, then eager and stable after its first read", () => {
            const a = c.signal(1);
            const b = c.signal(10);
            const pick = c.signal(true);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(pick) ? c.get(a) : c.get(b); }, void 0, Mode.Eager | Mode.Lazy | Mode.Stable);
            // @ts-expect-error: is() takes a Status; this pins what other values read
            expect([runs, c1.is(Mode.Eager), c1.is(TRACKING)]).toEqual([0, true, false]);
            c.set(a, 2);
            expect(runs).toBe(0);
            expect(c.peek(c1)).toBe(2);
            c.set(a, 3);
            expect(runs).toBe(2);
            c.set(pick, false);
            expect(runs).toBe(3);
            /** b was not read in the first run: it is not tracked. */
            c.set(b, 20);
            expect(runs).toBe(3);
            expect(c.peek(c1)).toBe(10);
        });
    });
});

describe("prev after a failed run", () => {
    test("a compute re-run after a failure gets the value it had before the failure as prev", () => {
        const s = c.signal(1);
        const prevs: number[] = [];
        const a = c.compute((c, prev) => {
            prevs.push(prev);
            const v = c.get(s);
            if (v === 2) {
                throw new Error("x");
            }
            return v * 10;
        }, 0);
        c.peek(a);
        c.set(s, 2);
        c.peek(a);
        c.set(s, 3);
        expect(c.peek(a)).toBe(30);
        expect(prevs).toEqual([0, 10, 10]);
    });

    test("a compute that fails twice in a row still starts from its last good value", () => {
        const s = c.signal(1);
        const prevs: unknown[] = [];
        const a = c.compute((c, prev) => {
            prevs.push(prev);
            const v = c.get(s);
            if (v > 1 && v < 4) {
                throw new Error("x" + v);
            }
            return v;
        });
        c.peek(a);
        c.set(s, 2);
        c.peek(a);
        c.set(s, 3);
        c.peek(a);
        c.set(s, 4);
        c.peek(a);
        expect(prevs).toEqual([void 0, 1, 1, 1]);
    });

    test("a bound compute re-run after a failure gets its last good value as prev", () => {
        const s = c.signal(1);
        const prevs: unknown[] = [];
        const a = c.compute(s, (v, c, prev) => {
            prevs.push(prev);
            if (v === 2) {
                throw new Error("x");
            }
            return v;
        });
        c.peek(a);
        c.set(s, 2);
        c.peek(a);
        c.set(s, 3);
        c.peek(a);
        expect(prevs).toEqual([void 0, 1, 1]);
    });

    test("a failed compute's get() gives its Defect, and its readers throw it", () => {
        const a = c.compute(() => {
            throw new Error("x");
        });
        const d = c.peek(a);
        expect((d.error as Error).message).toBe("x");
        let caught;
        c.peek(c.compute((c) => {
            try {
                c.get(a);
            } catch (e) {
                caught = e;
            }
        }));
        expect(caught).toBe(d);
    });

    test("a compute that recovers to the value it had before failing tells its readers", () => {
        const s = c.signal(1);
        const a = c.compute((c) => {
            if (c.get(s) === 2) {
                throw new Error("x");
            }
            return "ok";
        });
        const seen: string[] = [];
        c.root((r) => {
            r.effect((c) => {
                try {
                    seen.push(c.get(a));
                } catch (e) {
                    seen.push("error");
                }
            });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual(["ok", "error", "ok"]);
    });
});

describeSrc("a peek at idle that finds no dep changed", () => {
    test("clears the compute's pending flag, as a read inside a run does", () => {
        const s = c.signal(0);
        const a = c.compute((c) => c.get(s) >> 1);
        let runs = 0;
        const b = c.compute((c) => {
            runs++;
            return c.get(a) + 100;
        });
        c.set(s, 1); // a runs again to the same value: b is pending
        expect((b as unknown as ReceiverFields)._flag & FLAG_PENDING).not.toBe(0);
        expect(c.peek(b)).toBe(100);
        expect(runs).toBe(1);
        expect((b as unknown as ReceiverFields)._flag & FLAG_PENDING).toBe(0);
        c.set(s, 2); // a changes: b runs on its next read
        expect(c.peek(b)).toBe(101);
        expect(runs).toBe(2);
    });
});

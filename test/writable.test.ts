import { describe, test, expect, describeSrc } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Compute, Draft } from "#anod";
import type { ReceiverFields, SenderFields } from "#anod-internal";

/* Drafts: c.set(draft, value) overrides what the fn                    */
/* derived, until a dep changes and the fn runs again.                  */
/* -------------------------------------------------------------------- */

describe("draft", () => {
    describe("a plain write", () => {
        test("replaces the derived value without running the fn", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; });
            c.set(d, 5);
            expect(c.peek(d)).toBe(5);
            expect(runs).toBe(1);
        });

        test("runs the readers once, with the written value", () => {
            const s = c.signal(1);
            const d = c.draft((c) => c.get(s) * 10);
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(d)); });
            c.set(d, 5);
            expect(seen).toEqual([10, 5]);
        });

        test("of the value it already has runs no reader", () => {
            const s = c.signal(1);
            const d = c.draft((c) => c.get(s) * 10);
            let runs = 0;
            c.effect((c) => { c.get(d); runs++; });
            c.set(d, 10);
            expect(runs).toBe(1);
        });

        test("reaches the computes and effects below it, each once", () => {
            const s = c.signal(1);
            const d = c.draft((c) => c.get(s) * 10);
            let leftRuns = 0, rightRuns = 0;
            const left = c.compute((c) => { leftRuns++; return c.get(d) + 1; });
            const right = c.compute((c) => { rightRuns++; return c.get(d) + 2; });
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(left) + c.get(right)); });
            c.set(d, 100);
            expect(seen).toEqual([23, 203]);
            expect([leftRuns, rightRuns]).toEqual([2, 2]);
        });

        test("is undone by the next change of a dep, whose run gets it as prev", () => {
            const s = c.signal(1);
            const prevs: (number | undefined)[] = [];
            const d = c.draft<number>((c, prev) => { prevs.push(prev); return c.get(s) * 10; });
            c.set(d, 5);
            c.set(s, 2);
            expect(c.peek(d)).toBe(20);
            expect(prevs).toEqual([void 0, 5]);
        });

        test("can be kept by the fn, which sees it as prev", () => {
            const items = c.signal(["a", "b", "c"]);
            const selected = c.draft<string>((c, prev) => {
                const list = c.get(items);
                return prev !== void 0 && list.includes(prev) ? prev : list[0];
            });
            expect(c.peek(selected)).toBe("a");
            c.set(selected, "c");
            c.set(items, ["b", "c", "d"]);
            expect(c.peek(selected)).toBe("c");
            c.set(items, ["x", "y"]);
            expect(c.peek(selected)).toBe("x");
        });

        test("works on a bound compute, whose next run gets the dep, then prev", () => {
            const s = c.signal(1);
            const calls: unknown[][] = [];
            const d = c.draft(s, (v, c, prev) => { calls.push([v, prev]); return v * 10; });
            c.set(d, 5);
            expect(c.peek(d)).toBe(5);
            c.set(s, 2);
            expect(c.peek(d)).toBe(20);
            expect(calls).toEqual([[1, void 0], [2, 5]]);
        });

        test("works on a STABLE and on an EAGER compute", () => {
            const s = c.signal(1);
            let eagerRuns = 0;
            const stable = c.draft((c) => c.get(s) + 1, void 0, Mode.Stable);
            const eager = c.draft((c) => { eagerRuns++; return c.get(s) + 2; }, void 0, Mode.Eager);
            c.set(stable, 50);
            c.set(eager, 60);
            expect([c.peek(stable), c.peek(eager), eagerRuns]).toEqual([50, 60, 1]);
            c.set(s, 2);
            expect(eagerRuns).toBe(2);
            expect([c.peek(stable), c.peek(eager)]).toEqual([3, 4]);
        });

        test("to a disposed compute is ignored", () => {
            const s = c.signal(1);
            const d = c.draft((c) => c.get(s));
            c.dispose(d);
            c.set(d, 5);
            c.batch(() => { c.set(d, 6); });
            expect(() => c.peek(d)).toThrow();
        });

        test("accepts undefined and null as values", () => {
            const d = c.draft(() => 1);
            c.set(d, void 0);
            expect(c.peek(d)).toBe(void 0);
            c.set(d, null);
            expect(c.peek(d)).toBe(null);
        });
    });

    describe("an updater", () => {
        test("gets the current value", () => {
            const s = c.signal(1);
            const d = c.draft((c) => c.get(s) * 10);
            c.set(d, (v) => v + 1);
            expect(c.peek(d)).toBe(11);
        });

        test("brings a stale compute up to date first: it gets the value a read would", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; });
            c.set(s, 2);
            expect(runs).toBe(1);
            c.set(d, (v) => v + 1);
            expect(c.peek(d)).toBe(21);
            expect(runs).toBe(2);
        });

        test("does not run the fn of a compute that is up to date", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; });
            c.set(d, (v) => v + 1);
            c.set(d, (v) => v + 1);
            expect([c.peek(d), runs]).toEqual([12, 1]);
        });

        test("that throws outside a run throws to the caller, and writes nothing", () => {
            const d = c.draft(() => 1);
            expect(() => c.set(d, () => { throw "upd"; })).toThrow("upd");
            expect(c.peek(d)).toBe(1);
        });

        test("that throws in a batch throws from the batch once it lands, and the other writes land", () => {
            const d = c.draft(() => 1);
            const s = c.signal(0);
            let after = false;
            /** Changed 2026-11-30: a queued updater runs as the tick commits, not at the call. */
            expect(() => c.batch(() => {
                c.set(d, () => { throw "upd"; });
                after = true;
                c.set(s, 1);
            })).toThrow();
            expect(after).toBe(true);
            expect([c.peek(d), c.peek(s)]).toEqual([1, 1]);
        });
    });

    describe("an updater in a tick that already writes the compute", () => {
        test("an updater that writes the compute it updates: that write is queued after it, and lands last", () => {
            const d = c.draft(() => 1);
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(d)); });
            c.batch(() => {
                c.set(d, (v) => {
                    c.set(d, 5);
                    return v + 1;
                });
            });
            /** Changed 2026-11-30: the updater runs in the drain, so its own write comes after it. */
            expect(c.peek(d)).toBe(5);
            expect(seen).toEqual([1, 5]);
        });

        test("a compute written by the run that an updater's pull starts is not queued twice", () => {
            const s = c.signal(1);
            let target: Draft<number> | undefined;
            const writer = c.compute((c) => {
                const v = c.get(s);
                if (target) {
                    c.set(target, v * 100);
                }
                return v;
            });
            target = c.draft((c) => c.get(writer) + 1);
            c.set(s, 2);
            const got: number[] = [];
            c.batch(() => {
                c.set(target!, (v) => { got.push(v); return v + 1; });
            });
            expect(got).toEqual([200]);
            expect(c.peek(target)).toBe(201);
        });

        test("an updater on a compute that runs after it failed gets the value it had before", () => {
            const s = c.signal(0);
            let d: Draft<number>, got: number | undefined;
            d = c.draft((c) => {
                const v = c.get(s);
                if (v === 1) {
                    c.set(d, (cur) => { got = cur; return cur + 100; });
                    throw new Error("boom");
                }
                return v;
            });
            c.peek(d);
            /** Changed 2026-11-30: the updater runs as the tick commits, when the run's failure is already the value. */
            c.set(s, 1);
            c.peek(d);
            expect(got).toBe(0);
            expect(c.peek(d)).toBe(100);
        });

        test("an updater is not called on a compute that its own pull disposed", () => {
            const s = c.signal(1), t = c.signal(0);
            const up = c.compute((c) => {
                const v = c.get(s);
                if (v === 2) {
                    c.set(t, 1);
                }
                return v;
            });
            let d!: Draft<number>;
            c.effect((c) => {
                c.get(t);
                d = c.draft((c) => c.get(up) * 10);
            });
            const old = d;
            c.set(s, 2);
            let called = false;
            c.set(old, () => { called = true; return 99; });
            expect(called).toBe(false);
            expect(() => c.peek(old)).toThrow();
        });

        test("a compute written by a dep's fn while it is being checked takes the write as prev", () => {
            const s = c.signal(1);
            let b: Draft<string> | undefined;
            const prevs: (string | undefined)[] = [];
            const a = c.compute((c) => {
                const v = c.get(s);
                if (b) {
                    c.set(b, "from a" + v);
                }
                return v;
            });
            b = c.draft<string>((c, prev) => { prevs.push(prev); return "b" + c.get(a); });
            c.set(s, 2);
            expect(c.peek(b)).toBe("from a2");
            expect(a.is(Status.Error)).toBe(false);
        });
    });

    describe("in a batch", () => {
        test("the write lands when the batch ends: a read inside it sees the old value", () => {
            const d = c.draft(() => 1);
            let inside;
            c.batch(() => {
                c.set(d, 2);
                inside = c.peek(d);
            });
            expect(inside).toBe(1);
            expect(c.peek(d)).toBe(2);
        });

        test("two updaters both count, and a value then an updater builds on the value", () => {
            const d = c.draft(() => 1);
            c.batch(() => {
                c.set(d, (v) => v + 1);
                c.set(d, (v) => v + 1);
            });
            expect(c.peek(d)).toBe(3);
            c.batch(() => {
                c.set(d, 10);
                c.set(d, (v) => v * 2);
            });
            expect(c.peek(d)).toBe(20);
        });

        test("several writes run the readers once, with the last value", () => {
            const d = c.draft(() => 1);
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(d)); });
            c.batch(() => {
                c.set(d, 2);
                c.set(d, 3);
                c.set(d, 4);
            });
            expect(seen).toEqual([1, 4]);
        });

        test("a write that puts the value back runs its readers: each write lands on its own", () => {
            const d = c.draft(() => 1);
            let runs = 0;
            c.effect((c) => { c.get(d); runs++; });
            c.batch(() => {
                c.set(d, 2);
                c.set(d, 1);
            });
            /** Changed 2026-11-30: each write lands on its own, so the change and the change back are both changes. */
            expect(runs).toBe(2);
        });
    });

    describe("against a change of a dep", () => {
        test("a write to a stale compute brings it up to date first, then overrides it", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; });
            c.set(s, 2);
            expect(runs).toBe(1);
            c.set(d, 5);
            expect(runs).toBe(2);
            expect(c.peek(d)).toBe(5);
            expect(runs).toBe(2);
        });

        test("a later change of the dep still runs the fn again", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; });
            c.set(s, 2);
            c.set(d, 5);
            c.set(s, 3);
            expect(c.peek(d)).toBe(30);
            expect(runs).toBe(3);
        });

        test("a write to a compute over a stale compute wins, and is not cut off from it", () => {
            const s = c.signal(1);
            let innerRuns = 0, outerRuns = 0;
            const inner = c.compute((c) => { innerRuns++; return c.get(s) + 1; });
            const outer = c.draft((c) => { outerRuns++; return c.get(inner) * 2; });
            c.set(s, 2);
            c.set(outer, 7);
            expect(c.peek(outer)).toBe(7);
            expect([innerRuns, outerRuns]).toEqual([2, 2]);
            c.set(s, 3);
            expect(c.peek(outer)).toBe(8);
            expect([innerRuns, outerRuns]).toEqual([3, 3]);
        });

        test("a pending compute whose deps turn out unchanged is written without a run", () => {
            const s = c.signal(1);
            let runs = 0;
            const parity = c.compute((c) => c.get(s) % 2);
            const d = c.draft((c) => { runs++; return "p" + c.get(parity); });
            c.set(s, 3);
            c.set(d, "w");
            expect([c.peek(d), runs]).toEqual(["w", 1]);
            c.set(s, 4);
            expect([c.peek(d), runs]).toEqual(["p0", 2]);
        });

        test("a compute that reads other deps now than in its last run follows the ones it reads now", () => {
            const sel = c.signal(true), a = c.signal("a0"), b = c.signal("b0");
            const d = c.draft((c) => (c.get(sel) ? c.get(a) : c.get(b)));
            c.set(sel, false);
            c.set(d, "W");
            c.set(a, "a1");
            expect(c.peek(d)).toBe("W");
            c.set(b, "b1");
            expect(c.peek(d)).toBe("b1");
        });

        test("two computes that swap which reads the other: a write to the stale one neither throws nor loops", () => {
            const flag = c.signal(true), x = c.signal("x");
            let later: Draft<string>;
            const first = c.compute((c) => (c.get(flag) ? "f" : "F(" + c.get(later) + ")"));
            later = c.draft((c) => (c.get(flag) ? "L(" + c.get(first) + c.get(x) + ")" : "L(" + c.get(x) + ")"));
            c.set(flag, false);
            c.set(later, "W");
            expect(c.peek(later)).toBe("W");
            expect(c.peek(first)).toBe("F(W)");
            c.set(x, "y");
            expect(c.peek(later)).toBe("L(y)");
            expect(c.peek(first)).toBe("F(L(y))");
        });

        test("in one batch, a dep's change runs the fn again, whichever came first, with the write as prev", () => {
            const s = c.signal(1);
            const prevs: (number | undefined)[] = [];
            const d = c.draft<number>((c, prev) => { prevs.push(prev); return c.get(s) * 10; });
            c.batch(() => {
                c.set(s, 2);
                c.set(d, 99);
            });
            expect(c.peek(d)).toBe(20);
            c.batch(() => {
                c.set(d, 98);
                c.set(s, 3);
            });
            expect(c.peek(d)).toBe(30);
            expect(prevs).toEqual([void 0, 99, 98]);
        });

        test("in one batch, through a compute dep, in either order", () => {
            const s = c.signal(1);
            const inner = c.compute((c) => c.get(s) + 1);
            const outer = c.draft((c) => c.get(inner) * 2);
            c.batch(() => {
                c.set(s, 2);
                c.set(outer, 99);
            });
            expect(c.peek(outer)).toBe(6);
            c.batch(() => {
                c.set(outer, 98);
                c.set(s, 3);
            });
            expect(c.peek(outer)).toBe(8);
        });

        test("in one batch, a refresh and a write, in either order: the fn runs again with the write as prev", () => {
            const s = c.signal(1);
            for (const order of [0, 1]) {
                const prevs: (number | undefined)[] = [];
                const m = c.draft<number>((c, prev) => {
                    prevs.push(prev);
                    return c.get(s) * 10;
                });
                const seen: number[] = [];
                const r = c.root((r) => {
                    r.effect((c) => {
                        seen.push(c.get(m) as number);
                    });
                });
                c.batch(() => {
                    if (order === 0) {
                        c.refresh(m);
                        c.set(m, 99);
                    } else {
                        c.set(m, 99);
                        c.refresh(m);
                    }
                });
                expect(prevs).toEqual([void 0, 99]);
                /** The write told the reader, which runs, though the fn
                 *  gives 10 again: each write lands on its own. */
                expect(seen).toEqual([10, 10]);
                c.dispose(r);
            }
        });

        test("no fn runs while a batch's writes land: a compute sees the whole batch or none of it", () => {
            const s = c.signal(1), x = c.signal(10);
            const views: string[] = [];
            const a = c.compute((c) => { const v = c.get(s) + "," + c.get(x); views.push(v); return v; });
            const b = c.draft((c) => "b(" + c.get(a) + ")");
            views.length = 0;
            c.batch(() => {
                c.set(s, 2);
                c.set(b, "w");
                c.set(x, 20);
            });
            expect(c.peek(b)).toBe("b(2,20)");
            expect(views).toEqual(["2,20"]);
        });

        test("a compute that keeps its prev is not run on half a batch by a write below it", () => {
            const items = c.signal(["a", "b", "c"]), extra = c.signal<string[]>([]);
            const list = c.compute((c) => c.get(items).concat(c.get(extra)));
            const selected = c.draft<string>((c, prev) => {
                const l = c.get(list);
                return prev !== void 0 && l.includes(prev) ? prev : l[0];
            });
            const label = c.draft((c) => "selected: " + c.get(selected));
            c.set(selected, "c");
            c.batch(() => {
                c.set(items, ["a", "b"]);
                c.set(label, "custom");
                c.set(extra, ["c"]);
            });
            expect(c.peek(selected)).toBe("c");
        });

        test("a reader sees the write and the dep's change of one batch in one run", () => {
            const s = c.signal(1);
            const d = c.draft((c) => c.get(s) * 10);
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(d)); });
            c.batch(() => {
                c.set(d, 99);
                c.set(s, 2);
            });
            expect(seen).toEqual([10, 20]);
        });
    });

    describe("a compute that has never run", () => {
        test("unbound and deferred: the write runs it once, which links its deps", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; }, void 0, Mode.Lazy);
            expect(runs).toBe(0);
            c.set(d, 5);
            expect([c.peek(d), runs]).toEqual([5, 1]);
            c.set(s, 2);
            expect([c.peek(d), runs]).toEqual([20, 2]);
        });

        test("bound and deferred: the write runs it once too, and the dep's change runs it again", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft(s, (v) => { runs++; return v * 10; }, void 0, Mode.Lazy);
            c.set(d, 5);
            expect([c.peek(d), runs]).toEqual([5, 1]);
            c.set(s, 2);
            expect([c.peek(d), runs]).toEqual([20, 2]);
        });

        test("deferred, written in a batch", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => { runs++; return c.get(s) * 10; }, void 0, Mode.Lazy);
            c.batch(() => { c.set(d, 5); });
            expect([c.peek(d), runs]).toEqual([5, 1]);
            c.set(s, 2);
            expect(c.peek(d)).toBe(20);
        });
    });

    describe("a failed compute", () => {
        test("a write replaces the error", () => {
            const s = c.signal(0);
            const d = c.draft((c) => {
                if (c.get(s) === 1) {
                    throw new Error("boom");
                }
                return "ok";
            });
            c.set(s, 1);
            c.peek(d);
            expect(d.is(Status.Error)).toBe(true);
            c.set(d, "fixed");
            expect(d.is(Status.Error)).toBe(false);
            expect(c.peek(d)).toBe("fixed");
        });

        test("its readers run again, and no longer fail", () => {
            const s = c.signal(0);
            const d = c.draft((c) => {
                if (c.get(s) === 1) {
                    throw new Error("boom");
                }
                return "ok";
            });
            const seen: string[] = [];
            c.effect((c) => {
                const err = c.error(d);
                seen.push(err ? "error" : c.get(d));
            });
            c.set(s, 1);
            c.set(d, "fixed");
            expect(seen).toEqual(["ok", "error", "fixed"]);
        });

        test("the next run gets the written value as prev", () => {
            const s = c.signal(0);
            const prevs: (string | undefined)[] = [];
            const d = c.draft<string>((c, prev) => {
                prevs.push(prev);
                if (c.get(s) === 1) {
                    throw new Error("boom");
                }
                return "ok" + c.get(s);
            });
            c.set(s, 1);
            c.peek(d);
            c.set(d, "fixed");
            c.set(s, 2);
            expect(c.peek(d)).toBe("ok2");
            expect(prevs).toEqual([void 0, "ok0", "fixed"]);
        });

        test("an updater gets the last good value", () => {
            const s = c.signal(0);
            const d = c.draft((c) => {
                if (c.get(s) === 1) {
                    throw new Error("boom");
                }
                return 10;
            });
            c.set(s, 1);
            c.set(d, (v) => v + 1);
            expect(d.is(Status.Error)).toBe(false);
            expect(c.peek(d)).toBe(11);
        });
    });

    describe("written from inside a run", () => {
        test("an effect's write lands after its run, and its readers run then", () => {
            const trigger = c.signal(0);
            const d = c.draft(() => 1);
            const seen: number[] = [];
            let during;
            c.root((c) => {
                c.effect((c) => { seen.push(c.get(d)); });
                c.effect((c) => {
                    if (c.get(trigger) === 1) {
                        c.set(d, 2);
                        during = c.peek(d);
                    }
                });
            });
            c.set(trigger, 1);
            expect(during).toBe(1);
            expect(seen).toEqual([1, 2]);
        });

        test("a compute that writes to itself gets the value on the next tick, and does not run again", () => {
            const s = c.signal(1);
            let runs = 0;
            const d = c.draft((c) => {
                runs++;
                const v = c.get(s) * 10;
                if (v === 20) {
                    c.set(d, 21);
                }
                return v;
            });
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(d)); });
            c.set(s, 2);
            expect(seen).toEqual([10, 20, 21]);
            expect(runs).toBe(2);
            c.set(s, 3);
            expect(seen).toEqual([10, 20, 21, 30]);
        });

        test("a compute's updater on itself gets the value its run returned", () => {
            const s = c.signal(1);
            const d = c.draft((c) => {
                const v = c.get(s);
                if (v === 2) {
                    c.set(d, (cur) => cur + 100);
                }
                return v;
            });
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(d)); });
            c.set(s, 2);
            /** Changed 2026-11-30: the updater runs as the tick commits, after the run returned 2. */
            expect(seen).toEqual([1, 2, 102]);
        });

        test("an effect that reads a compute and corrects it runs again once", () => {
            const s = c.signal(5);
            const d = c.draft((c) => c.get(s));
            let runs = 0;
            c.effect((c) => {
                runs++;
                if (c.get(d) > 3) {
                    c.set(d, 3);
                }
            });
            expect(c.peek(d)).toBe(3);
            expect(runs).toBe(2);
            c.set(s, 9);
            expect(c.peek(d)).toBe(3);
            expect(runs).toBe(4);
        });

        test("a compute written by another compute's run", () => {
            const s = c.signal(1);
            const target = c.draft(() => 0);
            const writer = c.compute((c) => {
                const v = c.get(s);
                c.set(target, v * 100);
                return v;
            });
            expect(c.peek(target)).toBe(100);
            c.set(s, 2);
            c.peek(writer);
            expect(c.peek(target)).toBe(200);
        });

        test("a write in a step lands when the step ends", async () => {
            const d = c.draft(() => 1);
            const seen: number[] = [];
            let gate!: () => void;
            const wait = new Promise<void>((resolve) => { gate = resolve; });
            const r = c.root((c) => {
                c.effect((c) => { seen.push(c.get(d)); });
                c.spawn((c) => {
                    c.suspend(wait, () => {
                        c.set(d, 2);
                        c.set(d, (v) => v + 1);
                    });
                });
            });
            gate();
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            expect(seen).toEqual([1, 3]);
            c.dispose(r);
        });
    });

    describe("ownership", () => {
        test("a compute written and then disposed in one batch takes no write", () => {
            const d = c.draft(() => 1);
            const seen: (number | string)[] = [];
            c.effect((c) => {
                try {
                    seen.push(c.get(d));
                } catch (e) {
                    seen.push("gone");
                }
            });
            c.batch(() => {
                c.set(d, 2);
                c.dispose(d);
            });
            expect(seen[0]).toBe(1);
            expect(() => c.peek(d)).toThrow();
        });

        test("an owned compute is writable, and goes with its owner", () => {
            let d!: Draft<number>;
            const r = c.root((c) => {
                d = c.draft(() => 1);
            });
            c.set(d, 2);
            expect(c.peek(d)).toBe(2);
            c.dispose(r);
            c.set(d, 3);
            expect(() => c.peek(d)).toThrow();
        });
    });

    describeSrc("engine state", () => {
        test("a queued write holds nothing on the node, and lands as the tick commits", () => {
            const d = c.draft(() => ({ big: false }));
            const big = { big: true };
            let during: unknown;
            c.batch(() => {
                c.set(d, big);
                during = d._value;
            });
            expect(during).toEqual({ big: false });
            expect(d._value).toBe(big);
            expect(d._log).toBe(null);
        });

        test("a write keeps the two-way links of the compute and of its deps", () => {
            const a = c.signal(1), b = c.signal(2);
            const inner = c.compute((c) => c.get(a) + c.get(b));
            const outer = c.draft((c) => c.get(inner) + c.get(a));
            c.set(a, 5);
            c.set(outer, 0);
            c.set(b, 7);
            expect(c.peek(outer)).toBe(17);
            const links = (node: ReceiverFields) => {
                const out: SenderFields[] = [];
                if (node._dep1 !== null) {
                    out.push(node._dep1);
                }
                for (let i = 0; node._deps !== null && i < node._deps.length; i += 2) {
                    out.push(node._deps[i] as SenderFields);
                }
                return out;
            };
            const subsOf = (node: SenderFields) => {
                const out: ReceiverFields[] = [];
                if (node._sub1 !== null) {
                    out.push(node._sub1);
                }
                for (let i = 0; node._subs !== null && i < node._subs.length; i += 2) {
                    out.push(node._subs[i] as ReceiverFields);
                }
                return out;
            };
            expect(links(outer).sort()).toEqual([inner, a].sort());
            expect(subsOf(inner)).toEqual([outer]);
            expect(subsOf(a).length).toBe(2);
        });
    });
});

describeSrc("in the development build, only a draft or a channel takes a write", () => {
    const READONLY = "Cannot write a compute or a task: make a writable one with c.draft()";
    test("c.set() and c.touch(node, fn) on a compute or a task throw; a touch without fn doesn't", () => {
        const s = c.signal(1);
        const k = c.compute((c) => c.get(s));
        const t = c.task((c) => c.get(s));
        // @ts-expect-error: a compute is its fn's alone
        expect(() => c.set(k, 2)).toThrow(READONLY);
        // @ts-expect-error: a task is never written
        expect(() => c.set(t, 2)).toThrow(READONLY);
        // @ts-expect-error: c.touch(x, fn) is a write
        expect(() => c.touch(k, () => {})).toThrow(READONLY);
        expect(() => c.touch(k)).not.toThrow();
        expect([c.peek(k), c.peek(t)]).toEqual([1, 1]);
    });

    test("a draft, made anywhere, and a channel take one", () => {
        const l = c.draft(() => 1);
        const ch = c.channel(0);
        let inner!: Draft<number>;
        const r = c.root((r) => {
            r.spawn((sp) => { inner = sp.draft(() => 1); });
        });
        c.set(l, 2);
        c.set(ch, 3);
        c.set(inner, 4);
        expect([c.peek(l), c.peek(ch), c.peek(inner)]).toEqual([2, 3, 4]);
        c.dispose(r);
    });
});

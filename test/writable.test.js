import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, root, batch, c, DEFER, EAGER, STABLE, ERROR } from "#anod";

/* Writable computes: c.set(compute, value) overrides what the fn       */
/* derived, until a dep changes and the fn runs again.                  */
/* -------------------------------------------------------------------- */

describe("writable compute", () => {
    describe("a plain write", () => {
        test("replaces the derived value without running the fn", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; });
            c.set(d, 5);
            expect(d.get()).toBe(5);
            expect(runs).toBe(1);
        });

        test("runs the readers once, with the written value", () => {
            const s = signal(1);
            const d = c.compute((c) => c.val(s) * 10);
            const seen = [];
            c.effect((c) => { seen.push(c.val(d)); });
            c.set(d, 5);
            expect(seen).toEqual([10, 5]);
        });

        test("of the value it already has runs no reader", () => {
            const s = signal(1);
            const d = c.compute((c) => c.val(s) * 10);
            let runs = 0;
            c.effect((c) => { c.val(d); runs++; });
            c.set(d, 10);
            expect(runs).toBe(1);
        });

        test("reaches the computes and effects below it, each once", () => {
            const s = signal(1);
            const d = c.compute((c) => c.val(s) * 10);
            let leftRuns = 0, rightRuns = 0;
            const left = c.compute((c) => { leftRuns++; return c.val(d) + 1; });
            const right = c.compute((c) => { rightRuns++; return c.val(d) + 2; });
            const seen = [];
            c.effect((c) => { seen.push(c.val(left) + c.val(right)); });
            c.set(d, 100);
            expect(seen).toEqual([23, 203]);
            expect([leftRuns, rightRuns]).toEqual([2, 2]);
        });

        test("is undone by the next change of a dep, whose run gets it as prev", () => {
            const s = signal(1);
            const prevs = [];
            const d = c.compute((c, prev) => { prevs.push(prev); return c.val(s) * 10; });
            c.set(d, 5);
            c.set(s, 2);
            expect(d.get()).toBe(20);
            expect(prevs).toEqual([void 0, 5]);
        });

        test("can be kept by the fn, which sees it as prev", () => {
            const items = signal(["a", "b", "c"]);
            const selected = c.compute((c, prev) => {
                const list = c.val(items);
                return list.includes(prev) ? prev : list[0];
            });
            expect(selected.get()).toBe("a");
            c.set(selected, "c");
            c.set(items, ["b", "c", "d"]);
            expect(selected.get()).toBe("c");
            c.set(items, ["x", "y"]);
            expect(selected.get()).toBe("x");
        });

        test("works on a bound compute, whose next run gets the dep, then prev", () => {
            const s = signal(1);
            const calls = [];
            const d = c.compute(s, (v, c, prev) => { calls.push([v, prev]); return v * 10; });
            c.set(d, 5);
            expect(d.get()).toBe(5);
            c.set(s, 2);
            expect(d.get()).toBe(20);
            expect(calls).toEqual([[1, void 0], [2, 5]]);
        });

        test("works on a STABLE and on an EAGER compute", () => {
            const s = signal(1);
            let eagerRuns = 0;
            const stable = c.compute((c) => c.val(s) + 1, void 0, STABLE);
            const eager = c.compute((c) => { eagerRuns++; return c.val(s) + 2; }, void 0, EAGER);
            c.set(stable, 50);
            c.set(eager, 60);
            expect([stable.get(), eager.get(), eagerRuns]).toEqual([50, 60, 1]);
            c.set(s, 2);
            expect(eagerRuns).toBe(2);
            expect([stable.get(), eager.get()]).toEqual([3, 4]);
        });

        test("to a disposed compute is ignored", () => {
            const s = signal(1);
            const d = c.compute((c) => c.val(s));
            d.dispose();
            c.set(d, 5);
            batch(() => { c.set(d, 6); });
            expect(() => d.get()).toThrow();
        });

        test("accepts undefined and null as values", () => {
            const d = c.compute(() => 1);
            c.set(d, void 0);
            expect(d.get()).toBe(void 0);
            c.set(d, null);
            expect(d.get()).toBe(null);
        });
    });

    describe("an updater", () => {
        test("gets the current value", () => {
            const s = signal(1);
            const d = c.compute((c) => c.val(s) * 10);
            c.set(d, (v) => v + 1);
            expect(d.get()).toBe(11);
        });

        test("brings a stale compute up to date first: it gets the value a read would", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; });
            c.set(s, 2);
            expect(runs).toBe(1);
            c.set(d, (v) => v + 1);
            expect(d.get()).toBe(21);
            expect(runs).toBe(2);
        });

        test("does not run the fn of a compute that is up to date", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; });
            c.set(d, (v) => v + 1);
            c.set(d, (v) => v + 1);
            expect([d.get(), runs]).toEqual([12, 1]);
        });

        test("that throws outside a run throws to the caller, and writes nothing", () => {
            const d = c.compute(() => 1);
            expect(() => c.set(d, () => { throw "upd"; })).toThrow("upd");
            expect(d.get()).toBe(1);
        });

        test("that throws in a batch throws at the call, and the batch goes on", () => {
            const d = c.compute(() => 1);
            const s = signal(0);
            let caught;
            batch(() => {
                try {
                    c.set(d, () => { throw "upd"; });
                } catch (e) {
                    caught = e;
                }
                c.set(s, 1);
            });
            expect(caught).toBe("upd");
            expect([d.get(), s.get()]).toEqual([1, 1]);
        });
    });

    describe("an updater in a tick that already writes the compute", () => {
        test("an updater that writes the compute it updates: its own result lands last", () => {
            const d = c.compute(() => 1);
            batch(() => {
                c.set(d, (v) => {
                    c.set(d, 5);
                    return v + 1;
                });
            });
            expect(d.get()).toBe(2);
        });

        test("a compute written by the run that an updater's pull starts is not queued twice", () => {
            const s = signal(1);
            let target;
            const writer = c.compute((c) => {
                const v = c.val(s);
                if (target) {
                    c.set(target, v * 100);
                }
                return v;
            });
            target = c.compute((c) => c.val(writer) + 1);
            c.set(s, 2);
            const got = [];
            batch(() => {
                c.set(target, (v) => { got.push(v); return v + 1; });
            });
            expect(got).toEqual([200]);
            expect(target.get()).toBe(201);
        });

        test("an updater on a compute that runs after it failed gets the value it had before", () => {
            const s = signal(0);
            let d, got;
            d = c.compute((c) => {
                const v = c.val(s);
                if (v === 1) {
                    throw new Error("boom");
                }
                if (v === 2) {
                    c.set(d, (cur) => { got = cur; return cur + 100; });
                }
                return v;
            });
            c.set(s, 1);
            d.get();
            c.set(s, 2);
            expect(d.get()).toBe(100);
            expect(got).toBe(0);
        });

        test("an updater is not called on a compute that its own pull disposed", () => {
            const s = signal(1), t = signal(0);
            const up = c.compute((c) => {
                const v = c.val(s);
                if (v === 2) {
                    c.set(t, 1);
                }
                return v;
            });
            let d;
            c.effect((c) => {
                c.val(t);
                d = c.compute((c) => c.val(up) * 10);
            });
            const old = d;
            c.set(s, 2);
            let called = false;
            c.set(old, () => { called = true; return 99; });
            expect(called).toBe(false);
            expect(() => old.get()).toThrow();
        });

        test("a compute written by a dep's fn while it is being checked takes the write as prev", () => {
            const s = signal(1);
            let b;
            const prevs = [];
            const a = c.compute((c) => {
                const v = c.val(s);
                if (b) {
                    c.set(b, "from a" + v);
                }
                return v;
            });
            b = c.compute((c, prev) => { prevs.push(prev); return "b" + c.val(a); });
            c.set(s, 2);
            expect(b.get()).toBe("from a2");
            expect(a.is(ERROR)).toBe(false);
        });
    });

    describe("in a batch", () => {
        test("the write lands when the batch ends: a read inside it sees the old value", () => {
            const d = c.compute(() => 1);
            let inside;
            batch(() => {
                c.set(d, 2);
                inside = d.get();
            });
            expect(inside).toBe(1);
            expect(d.get()).toBe(2);
        });

        test("two updaters both count, and a value then an updater builds on the value", () => {
            const d = c.compute(() => 1);
            batch(() => {
                c.set(d, (v) => v + 1);
                c.set(d, (v) => v + 1);
            });
            expect(d.get()).toBe(3);
            batch(() => {
                c.set(d, 10);
                c.set(d, (v) => v * 2);
            });
            expect(d.get()).toBe(20);
        });

        test("several writes run the readers once, with the last value", () => {
            const d = c.compute(() => 1);
            const seen = [];
            c.effect((c) => { seen.push(c.val(d)); });
            batch(() => {
                c.set(d, 2);
                c.set(d, 3);
                c.set(d, 4);
            });
            expect(seen).toEqual([1, 4]);
        });

        test("a write that puts the value back runs no reader", () => {
            const d = c.compute(() => 1);
            let runs = 0;
            c.effect((c) => { c.val(d); runs++; });
            batch(() => {
                c.set(d, 2);
                c.set(d, 1);
            });
            expect(runs).toBe(1);
        });
    });

    describe("against a change of a dep", () => {
        test("a write to a stale compute brings it up to date first, then overrides it", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; });
            c.set(s, 2);
            expect(runs).toBe(1);
            c.set(d, 5);
            expect(runs).toBe(2);
            expect(d.get()).toBe(5);
            expect(runs).toBe(2);
        });

        test("a later change of the dep still runs the fn again", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; });
            c.set(s, 2);
            c.set(d, 5);
            c.set(s, 3);
            expect(d.get()).toBe(30);
            expect(runs).toBe(3);
        });

        test("a write to a compute over a stale compute wins, and is not cut off from it", () => {
            const s = signal(1);
            let innerRuns = 0, outerRuns = 0;
            const inner = c.compute((c) => { innerRuns++; return c.val(s) + 1; });
            const outer = c.compute((c) => { outerRuns++; return c.val(inner) * 2; });
            c.set(s, 2);
            c.set(outer, 7);
            expect(outer.get()).toBe(7);
            expect([innerRuns, outerRuns]).toEqual([2, 2]);
            c.set(s, 3);
            expect(outer.get()).toBe(8);
            expect([innerRuns, outerRuns]).toEqual([3, 3]);
        });

        test("a pending compute whose deps turn out unchanged is written without a run", () => {
            const s = signal(1);
            let runs = 0;
            const parity = c.compute((c) => c.val(s) % 2);
            const d = c.compute((c) => { runs++; return "p" + c.val(parity); });
            c.set(s, 3);
            c.set(d, "w");
            expect([d.get(), runs]).toEqual(["w", 1]);
            c.set(s, 4);
            expect([d.get(), runs]).toEqual(["p0", 2]);
        });

        test("a compute that reads other deps now than in its last run follows the ones it reads now", () => {
            const sel = signal(true), a = signal("a0"), b = signal("b0");
            const d = c.compute((c) => (c.val(sel) ? c.val(a) : c.val(b)));
            c.set(sel, false);
            c.set(d, "W");
            c.set(a, "a1");
            expect(d.get()).toBe("W");
            c.set(b, "b1");
            expect(d.get()).toBe("b1");
        });

        test("two computes that swap which reads the other: a write to the stale one neither throws nor loops", () => {
            const flag = signal(true), x = signal("x");
            let later;
            const first = c.compute((c) => (c.val(flag) ? "f" : "F(" + c.val(later) + ")"));
            later = c.compute((c) => (c.val(flag) ? "L(" + c.val(first) + c.val(x) + ")" : "L(" + c.val(x) + ")"));
            c.set(flag, false);
            c.set(later, "W");
            expect(later.get()).toBe("W");
            expect(first.get()).toBe("F(W)");
            c.set(x, "y");
            expect(later.get()).toBe("L(y)");
            expect(first.get()).toBe("F(L(y))");
        });

        test("in one batch, a dep's change runs the fn again, whichever came first, with the write as prev", () => {
            const s = signal(1);
            const prevs = [];
            const d = c.compute((c, prev) => { prevs.push(prev); return c.val(s) * 10; });
            batch(() => {
                c.set(s, 2);
                c.set(d, 99);
            });
            expect(d.get()).toBe(20);
            batch(() => {
                c.set(d, 98);
                c.set(s, 3);
            });
            expect(d.get()).toBe(30);
            expect(prevs).toEqual([void 0, 99, 98]);
        });

        test("in one batch, through a compute dep, in either order", () => {
            const s = signal(1);
            const inner = c.compute((c) => c.val(s) + 1);
            const outer = c.compute((c) => c.val(inner) * 2);
            batch(() => {
                c.set(s, 2);
                c.set(outer, 99);
            });
            expect(outer.get()).toBe(6);
            batch(() => {
                c.set(outer, 98);
                c.set(s, 3);
            });
            expect(outer.get()).toBe(8);
        });

        test("no fn runs while a batch's writes land: a compute sees the whole batch or none of it", () => {
            const s = signal(1), x = signal(10);
            const views = [];
            const a = c.compute((c) => { const v = c.val(s) + "," + c.val(x); views.push(v); return v; });
            const b = c.compute((c) => "b(" + c.val(a) + ")");
            views.length = 0;
            batch(() => {
                c.set(s, 2);
                c.set(b, "w");
                c.set(x, 20);
            });
            expect(b.get()).toBe("b(2,20)");
            expect(views).toEqual(["2,20"]);
        });

        test("a compute that keeps its prev is not run on half a batch by a write below it", () => {
            const items = signal(["a", "b", "c"]), extra = signal([]);
            const list = c.compute((c) => c.val(items).concat(c.val(extra)));
            const selected = c.compute((c, prev) => {
                const l = c.val(list);
                return l.includes(prev) ? prev : l[0];
            });
            const label = c.compute((c) => "selected: " + c.val(selected));
            c.set(selected, "c");
            batch(() => {
                c.set(items, ["a", "b"]);
                c.set(label, "custom");
                c.set(extra, ["c"]);
            });
            expect(selected.get()).toBe("c");
        });

        test("a reader sees the write and the dep's change of one batch in one run", () => {
            const s = signal(1);
            const d = c.compute((c) => c.val(s) * 10);
            const seen = [];
            c.effect((c) => { seen.push(c.val(d)); });
            batch(() => {
                c.set(d, 99);
                c.set(s, 2);
            });
            expect(seen).toEqual([10, 20]);
        });
    });

    describe("a compute that has never run", () => {
        test("unbound and deferred: the write runs it once, which links its deps", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; }, void 0, DEFER);
            expect(runs).toBe(0);
            c.set(d, 5);
            expect([d.get(), runs]).toEqual([5, 1]);
            c.set(s, 2);
            expect([d.get(), runs]).toEqual([20, 2]);
        });

        test("bound and deferred: the write runs it once too, and the dep's change runs it again", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute(s, (v) => { runs++; return v * 10; }, void 0, DEFER);
            c.set(d, 5);
            expect([d.get(), runs]).toEqual([5, 1]);
            c.set(s, 2);
            expect([d.get(), runs]).toEqual([20, 2]);
        });

        test("deferred, written in a batch", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => { runs++; return c.val(s) * 10; }, void 0, DEFER);
            batch(() => { c.set(d, 5); });
            expect([d.get(), runs]).toEqual([5, 1]);
            c.set(s, 2);
            expect(d.get()).toBe(20);
        });
    });

    describe("a failed compute", () => {
        test("a write replaces the error", () => {
            const s = signal(0);
            const d = c.compute((c) => {
                if (c.val(s) === 1) {
                    throw new Error("boom");
                }
                return "ok";
            });
            c.set(s, 1);
            d.get();
            expect(d.is(ERROR)).toBe(true);
            c.set(d, "fixed");
            expect(d.is(ERROR)).toBe(false);
            expect(d.get()).toBe("fixed");
        });

        test("its readers run again, and no longer fail", () => {
            const s = signal(0);
            const d = c.compute((c) => {
                if (c.val(s) === 1) {
                    throw new Error("boom");
                }
                return "ok";
            });
            const seen = [];
            c.effect((c) => {
                const err = c.rejected(d);
                seen.push(err ? "error" : c.val(d));
            });
            c.set(s, 1);
            c.set(d, "fixed");
            expect(seen).toEqual(["ok", "error", "fixed"]);
        });

        test("the next run gets the written value as prev", () => {
            const s = signal(0);
            const prevs = [];
            const d = c.compute((c, prev) => {
                prevs.push(prev);
                if (c.val(s) === 1) {
                    throw new Error("boom");
                }
                return "ok" + c.val(s);
            });
            c.set(s, 1);
            d.get();
            c.set(d, "fixed");
            c.set(s, 2);
            expect(d.get()).toBe("ok2");
            expect(prevs).toEqual([void 0, "ok0", "fixed"]);
        });

        test("an updater gets the last good value", () => {
            const s = signal(0);
            const d = c.compute((c) => {
                if (c.val(s) === 1) {
                    throw new Error("boom");
                }
                return 10;
            });
            c.set(s, 1);
            c.set(d, (v) => v + 1);
            expect(d.is(ERROR)).toBe(false);
            expect(d.get()).toBe(11);
        });
    });

    describe("written from inside a run", () => {
        test("an effect's write lands after its run, and its readers run then", () => {
            const trigger = signal(0);
            const d = c.compute(() => 1);
            const seen = [];
            let during;
            root((c) => {
                c.effect((c) => { seen.push(c.val(d)); });
                c.effect((c) => {
                    if (c.val(trigger) === 1) {
                        c.set(d, 2);
                        during = d.get();
                    }
                });
            });
            c.set(trigger, 1);
            expect(during).toBe(1);
            expect(seen).toEqual([1, 2]);
        });

        test("a compute that writes to itself gets the value on the next tick, and does not run again", () => {
            const s = signal(1);
            let runs = 0;
            const d = c.compute((c) => {
                runs++;
                const v = c.val(s) * 10;
                if (v === 20) {
                    c.set(d, 21);
                }
                return v;
            });
            const seen = [];
            c.effect((c) => { seen.push(c.val(d)); });
            c.set(s, 2);
            expect(seen).toEqual([10, 20, 21]);
            expect(runs).toBe(2);
            c.set(s, 3);
            expect(seen).toEqual([10, 20, 21, 30]);
        });

        test("a compute's updater on itself gets the value its run started from", () => {
            const s = signal(1);
            const d = c.compute((c) => {
                const v = c.val(s);
                if (v === 2) {
                    c.set(d, (cur) => cur + 100);
                }
                return v;
            });
            const seen = [];
            c.effect((c) => { seen.push(c.val(d)); });
            c.set(s, 2);
            expect(seen).toEqual([1, 2, 101]);
        });

        test("an effect that reads a compute and corrects it runs again once", () => {
            const s = signal(5);
            const d = c.compute((c) => c.val(s));
            let runs = 0;
            c.effect((c) => {
                runs++;
                if (c.val(d) > 3) {
                    c.set(d, 3);
                }
            });
            expect(d.get()).toBe(3);
            expect(runs).toBe(2);
            c.set(s, 9);
            expect(d.get()).toBe(3);
            expect(runs).toBe(4);
        });

        test("a compute written by another compute's run", () => {
            const s = signal(1);
            const target = c.compute(() => 0);
            const writer = c.compute((c) => {
                const v = c.val(s);
                c.set(target, v * 100);
                return v;
            });
            expect(target.get()).toBe(100);
            c.set(s, 2);
            writer.get();
            expect(target.get()).toBe(200);
        });

        test("a write after an await lands when the step ends", async () => {
            const d = c.compute(() => 1);
            const seen = [];
            let gate;
            const wait = new Promise((resolve) => { gate = resolve; });
            const r = root((c) => {
                c.effect((c) => { seen.push(c.val(d)); });
                c.spawn(async (c) => {
                    await c.suspend(wait);
                    c.set(d, 2);
                    c.set(d, (v) => v + 1);
                });
            });
            gate();
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(seen).toEqual([1, 3]);
            r.dispose();
        });
    });

    describe("ownership", () => {
        test("a compute written and then disposed in one batch takes no write", () => {
            const d = c.compute(() => 1);
            const seen = [];
            c.effect((c) => {
                try {
                    seen.push(c.val(d));
                } catch (e) {
                    seen.push("gone");
                }
            });
            batch(() => {
                c.set(d, 2);
                d.dispose();
            });
            expect(seen[0]).toBe(1);
            expect(() => d.get()).toThrow();
        });

        test("an owned compute is writable, and goes with its owner", () => {
            let d;
            const r = root((c) => {
                d = c.compute(() => 1);
            });
            c.set(d, 2);
            expect(d.get()).toBe(2);
            r.dispose();
            c.set(d, 3);
            expect(() => d.get()).toThrow();
        });
    });

    describeSrc("engine state", () => {
        test("the pending value is dropped once the write has landed", () => {
            const d = c.compute(() => 1);
            const big = { big: true };
            batch(() => {
                c.set(d, big);
                expect(d._pending).toBe(big);
            });
            expect(d._value).toBe(big);
            expect(d._pending).toBe(void 0);
        });

        test("a write keeps the two-way links of the compute and of its deps", () => {
            const a = signal(1), b = signal(2);
            const inner = c.compute((c) => c.val(a) + c.val(b));
            const outer = c.compute((c) => c.val(inner) + c.val(a));
            c.set(a, 5);
            c.set(outer, 0);
            c.set(b, 7);
            expect(outer.get()).toBe(17);
            const links = (node) => {
                const out = [];
                if (node._dep1 !== null) {
                    out.push(node._dep1);
                }
                for (let i = 0; node._deps !== null && i < node._deps.length; i += 2) {
                    out.push(node._deps[i]);
                }
                return out;
            };
            const subsOf = (node) => {
                const out = [];
                if (node._sub1 !== null) {
                    out.push(node._sub1);
                }
                for (let i = 0; node._subs !== null && i < node._subs.length; i += 2) {
                    out.push(node._subs[i]);
                }
                return out;
            };
            expect(links(outer).sort()).toEqual([inner, a].sort());
            expect(subsOf(inner)).toEqual([outer]);
            expect(subsOf(a).length).toBe(2);
        });
    });
});

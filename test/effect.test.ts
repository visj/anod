import { describe, test, expect } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Effect, RootContext, Signal } from "#anod";

describe("effect", () => {
    describe("modifies signals", () => {
        test("batches data while executing", () => {
            const s1 = c.signal(false);
            const s2 = c.signal(0);
            let v1;

            c.effect(c => {
                if (c.get(s1)) {
                    c.set(s2, 1);
                    v1 = c.peek(s2);
                    c.set(s1, false);
                }
            });

            c.set(s1, true);
            expect(c.peek(s2)).toBe(1); // "Outer state should update"
            expect(v1).toBe(0); // "Inner state should read previous value until batch ends"
        });

        test("throws when continually setting a direct dependency", () => {
            const s1 = c.signal(1);
            expect(() => {
                c.effect(c => {
                    c.get(s1);
                    c.set(s1, c.peek(s1) + 1); // Triggers runaway cycle
                });
            }).toThrow(); // "Should throw runaway cycle"
        });

        test("throws when continually setting an indirect dependency", () => {
            const s1 = c.signal(1);
            const c1 = c.compute(c => c.get(s1));
            const c2 = c.compute(c => c.get(c1));
            const c3 = c.compute(c => c.get(c2));

            expect(() => {
                c.effect(c => {
                    c.get(c3);
                    c.set(s1, c.peek(s1) + 1); // Triggers runaway cycle
                });
            }).toThrow(); // "Should throw runaway cycle through computes"
        });

        test("throws on error inside batch", () => {
            const s1 = c.signal(false);
            const s2 = c.signal(1);

            c.effect(c => {
                if (c.get(s1)) {
                    throw new Error("Intentional Error");
                }
            });
            c.effect(c => { c.get(s2); });

            expect(() => {
                c.batch(() => {
                    c.set(s1, true);
                    c.set(s2, 2);
                });
            }).toThrow(); // "Batch should surface the thrown error"

            expect(c.peek(s2)).toBe(2); // "Other mutations in batch should still apply"
        });
    });

    test("propagates changes topologically", () => {
        let seq = "";
        const s1 = c.signal(0);
        const s2 = c.signal(0);
        const c1 = c.compute(c => { seq += "c1"; return c.get(s1); });

        c.effect(c => {
            seq += "e1";
            c.set(s2, c.get(s1));
        });

        const c2 = c.compute(c => { seq += "c2"; return c.get(s2); });

        c.effect(c => {
            seq += "e2s2{" + c.get(s2) + "}";
            c.get(c1);
        });

        c.effect(c => {
            seq += "e3s2{" + c.get(s2) + "}";
            c.get(c2);
        });
        seq = "";
        c.set(s1, 1);
        expect(seq).toBe("c1e2s2{0}e1e3s2{1}c2e2s2{1}"); // "Pull: effects pull computes lazily"
    });

    describe("cleanup", () => {
        test("is called when effect is updated", () => {
            const s1 = c.signal(1);
            let count = 0;

            c.effect(c => {
                c.get(s1);
                c.cleanup(() => { count++; });
            });

            expect(count).toBe(0);
            c.set(s1, 2);
            expect(count).toBe(1); // "Cleanup triggered on update"
        });

        test("can be called from within a subcomputation", () => {
            const s1 = c.signal(1);
            let calls = 0;

            c.root(r => {
                r.effect(c => {
                    c.get(s1);
                    c.effect(c2 => {
                        c2.cleanup(() => { calls++; });
                    });
                });
            });

            expect(calls).toBe(0);
            c.set(s1, 2);
            expect(calls).toBe(1); // "Nested effect cleanup triggered"
        });

        test("is run only once when a scope is disposed", () => {
            const s1 = c.signal(1);
            let calls = 0;

            const r1 = c.root(r => {
                r.effect(c => {
                    c.get(s1);
                    c.cleanup(() => { calls++; });
                });

                expect(calls).toBe(0);
            });

            /** Changed 2026-11-23 (snapshot): a root fn is a run, so the write is made after it returns. */
            c.set(s1, c.peek(s1) + 1);
            expect(calls).toBe(1); // "Update causes 1 cleanup"

            c.dispose(r1);
            expect(calls).toBe(2); // "Dispose triggers final cleanup"

            c.set(s1, c.peek(s1) + 1);
            expect(calls).toBe(2); // "Subsequent sets do nothing because node is dead"
        });
    });

    test("bound and unbound fns get args, bound ones the dep's value first", () => {
        const s1 = c.signal(1);
        const got: (string[] | (string | number)[])[] = [];
        c.effect((c, args) => { got.push(["u", args]); }, void 0, "A1");
        c.effect(s1, (v, c, args) => { got.push(["b", v, args]); }, void 0, "A2");
        expect(got).toEqual([["u", "A1"], ["b", 1, "A2"]]);
    });

    test("an effect created by its root's context inside a run is not owned by the run", () => {
        /** Changed 2026-11-29 (dev build): the global c throws in a run, so the effect is made through the root of the run's tree. */
        const s1 = c.signal(0);
        const s2 = c.signal(0);
        const log: number[] = [];
        let made = false;
        const r = c.root((r) => {
            r.effect(cx => {
                cx.get(s1);
                if (!made) {
                    made = true;
                    r.effect(c => { log.push(c.get(s2)); });
                }
            });
        });
        c.set(s1, 1);
        c.set(s2, 1);
        expect(log).toEqual([0, 1]);
        c.dispose(r);
    });

    test("an effect that stops reading everything, then starts again, tracks again", () => {
        const on = c.signal(true);
        const s1 = c.signal(0);
        let runs = 0;
        const gate = c.compute(c => c.get(on));
        c.effect(c => {
            runs++;
            if (c.get(gate)) {
                c.get(s1);
            }
        });
        c.set(on, false);
        c.set(s1, 1);
        expect(runs).toBe(2);
        c.set(on, true);
        c.set(s1, 2);
        expect(runs).toBe(4);
    });

    describe("nested effects", () => {
        test("owner effects run before leaf effects, and leaves in the order they were notified", () => {
            const s1 = c.signal(0);
            const log: string[] = [];
            c.root(r => {
                r.effect(c => { c.get(s1); log.push("A"); });
                r.effect(c => { c.get(s1); log.push("B"); c.effect(() => { }); });
                r.subscribe(s1, () => { log.push("C"); });
            });
            log.length = 0;
            c.set(s1, 1);
            expect(log).toEqual(["B", "A", "C"]);
        });

        test("a parent's re-run disposes its old child before the child can run with the new value", () => {
            const s1 = c.signal(0);
            const log: string[] = [];
            c.root(r => {
                r.effect(c => {
                    const v = c.get(s1);
                    log.push("parent " + v);
                    c.effect(c => { log.push("child " + v + " sees " + c.get(s1)); });
                });
            });
            c.set(s1, 1);
            expect(log).toEqual(["parent 0", "child 0 sees 0", "parent 1", "child 1 sees 1"]);
        });

        test("a grandchild queued at a deeper level is disposed by its grandparent's re-run", () => {
            const s1 = c.signal(0);
            const log: string[] = [];
            c.root(r => {
                r.effect(c => {
                    const v = c.get(s1);
                    c.effect(c => {
                        c.effect(c => { log.push("gc " + v + " " + c.get(s1)); });
                        c.effect(() => { });
                    });
                });
            });
            c.set(s1, 1);
            c.set(s1, 2);
            expect(log).toEqual(["gc 0 0", "gc 1 1", "gc 2 2"]);
        });

        test("a parent and the child it creates both read one signal: each runs once per write", () => {
            const s1 = c.signal(1);
            let parent = 0;
            let child = 0;
            c.root(r => {
                r.effect(c => {
                    parent++;
                    c.get(s1);
                    c.effect(c => { child++; c.get(s1); });
                    c.get(s1);
                });
            });
            c.set(s1, 2);
            c.set(s1, 3);
            expect(parent).toBe(3);
            expect(child).toBe(3);
        });

        test("effects nested six deep each run once, outermost first, on a shared write", () => {
            const s1 = c.signal(0);
            const order: number[] = [];
            c.root(r => {
                const make = (c: RootContext, depth: number) => {
                    c.effect((c) => {
                        c.get(s1);
                        order.push(depth);
                        if (depth < 6) {
                            make(c, depth + 1);
                        }
                    });
                };
                make(r, 1);
            });
            order.length = 0;
            c.set(s1, 1);
            expect(order).toEqual([1, 2, 3, 4, 5, 6]);
        });

        test("a deep child re-runs alone when only its dep changes", () => {
            const a = c.signal(0);
            const b = c.signal(0);
            const order: string[] = [];
            c.root(r => {
                r.effect(c => {
                    c.get(a);
                    order.push("p");
                    c.effect(c => {
                        order.push("m");
                        c.effect(c => {
                            c.effect(c => {
                                c.effect(c => { c.get(b); order.push("leaf"); });
                            });
                        });
                    });
                });
            });
            order.length = 0;
            c.set(b, 1);
            expect(order).toEqual(["leaf"]);
            c.set(a, 1);
            expect(order).toEqual(["leaf", "p", "m", "leaf"]);
        });

        test("a child reads a signal its parent made in the same run: writes to it run the child, the parent's re-run replaces both", () => {
            const s1 = c.signal(1);
            const seen: number[] = [];
            let local!: Signal<number>;
            c.root(r => {
                r.effect(c => {
                    local = c.signal(c.get(s1) * 100);
                    c.effect(c => { seen.push(c.get(local)); });
                });
            });
            c.set(local, 101);
            c.set(s1, 2);
            c.set(local, 201);
            expect(seen).toEqual([100, 101, 200, 201]);
        });
    });

    describe("errors", () => {
        test("a run that throws with no recover disposes the effect; the rest of the queue runs, and the error escapes the write", () => {
            const s1 = c.signal(0);
            const log: number[] = [];
            let bad!: Effect;
            c.root(r => {
                bad = r.effect(c => {
                    if (c.get(s1) === 1) {
                        throw new Error("bad");
                    }
                });
                r.effect(c => { log.push(c.get(s1)); });
            });
            let thrown;
            try {
                c.set(s1, 1);
            } catch (err) {
                thrown = err;
            }
            expect(thrown.error.message).toBe("bad");
            expect(log).toEqual([0, 1]);
            expect(bad.is(Status.Disposed)).toBe(true);
            c.set(s1, 2);
            expect(log).toEqual([0, 1, 2]);
        });

        test("a bound effect over a compute in the error state fails without calling its fn", () => {
            const s1 = c.signal(1);
            const log: (string | number)[] = [];
            const c1 = c.compute(c => {
                if (c.get(s1) < 0) {
                    throw "neg";
                }
                return c.get(s1);
            });
            c.root(r => {
                r.recover(err => { log.push("recover " + err.error); });
                r.effect(c1, v => { log.push(v); });
            });
            c.set(s1, -1);
            c.set(s1, 3);
            expect(log).toEqual([1, "recover neg"]);
        });
    });

    describe("bound LAZY", () => {
        test("is not run by an equal write, and runs on the first real change", () => {
            const s1 = c.signal(1);
            const seen: number[] = [];
            c.effect(s1, v => { seen.push(v); }, Mode.Lazy);
            c.set(s1, 1);
            expect(seen).toEqual([]);
            c.set(s1, 2);
            expect(seen).toEqual([2]);
        });

        test("refresh() runs it with its dep's value", () => {
            const s1 = c.signal(3);
            const seen: number[] = [];
            const e1 = c.effect(s1, v => { seen.push(v); }, Mode.Lazy);
            c.refresh(e1);
            c.set(s1, 4);
            expect(seen).toEqual([3, 4]);
        });

        test("over a stale compute, a recompute to the same value does not run it", () => {
            const s1 = c.signal(1);
            const parity = c.compute(c => c.get(s1) % 2);
            c.peek(parity);
            c.set(s1, 3);
            let runs = 0;
            c.root(r => { r.effect(parity, () => { runs++; }, Mode.Lazy); });
            expect(runs).toBe(0);
            c.set(s1, 5);
            expect(runs).toBe(0);
            c.set(s1, 6);
            expect(runs).toBe(1);
        });

        test("created in a batch over a compute the batch makes stale, a recompute to the same value does not run it", () => {
            const s1 = c.signal(1);
            const parity = c.compute(c => c.get(s1) % 2);
            c.peek(parity);
            let runs = 0;
            c.batch(() => {
                c.set(s1, 3);
                c.root(r => { r.effect(parity, () => { runs++; }, Mode.Lazy); });
            });
            expect(runs).toBe(0);
            c.set(s1, 5);
            expect(runs).toBe(0);
            c.set(s1, 6);
            expect(runs).toBe(1);
        });

        test("the change its creation's pull made to its dep is not one it missed", () => {
            const s1 = c.signal(1);
            const tens = c.compute(c => Math.floor(c.get(s1) / 10));
            c.peek(tens);
            c.set(s1, 15);
            let runs = 0;
            c.root(r => { r.effect(tens, () => { runs++; }, Mode.Lazy); });
            c.set(s1, 16);
            expect(runs).toBe(0);
            c.set(s1, 25);
            expect(runs).toBe(1);
        });
    });
});

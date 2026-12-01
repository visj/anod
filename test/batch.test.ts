import { describe, test, expect, thrown } from "#test-runner";
import { c, Mode } from "#anod";
import { flush, Defect } from "#anod-internal";
import type { Compute } from "#anod";


describe("batch", () => {
    test("batches changes until end", () => {
        const s1 = c.signal(1);
        c.batch(() => {
            c.set(s1, 2);
            expect(c.peek(s1)).toBe(1);
        });
        expect(c.peek(s1)).toBe(2);
    });

    test("stops propagation within batch scope", () => {
        const s1 = c.signal(1);
        const c1 = c.compute(c => c.get(s1));

        c.batch(() => {
            c.set(s1, 2);
            expect(c.peek(c1)).toBe(1);
        });
        expect(c.peek(c1)).toBe(2);
    });

    test("a batch that writes nothing new runs nothing", () => {
        const s1 = c.signal(1);
        const s2 = c.signal({ k: 1 });
        let runs = 0;
        c.effect(c => { c.get(s1); c.get(s2); runs++; });
        c.batch(() => { });
        c.batch(() => { c.set(s1, 1); });
        c.batch(() => { c.set(s2, v => v); });
        expect(runs).toBe(1);
        /** Changed 2026-11-30: each queued write lands on its own, so a change and a change back are both changes. */
        c.batch(() => {
            c.set(s1, 2);
            c.set(s1, 1);
        });
        expect(runs).toBe(2);
    });

    test("a batch writing every input of a diamond runs each node once", () => {
        const a = c.signal(1);
        const b = c.signal(1);
        const runs = { x: 0, y: 0, z: 0, e: 0 };
        const x = c.compute(c => { runs.x++; return c.get(a) + c.get(b); });
        const y = c.compute(c => { runs.y++; return c.get(a) * c.get(b); });
        const z = c.compute(c => { runs.z++; return c.get(x) + c.get(y); });
        c.effect(c => { runs.e++; c.get(z); c.get(a); });
        c.batch(() => {
            c.set(a, 2);
            c.set(b, 3);
        });
        expect(runs).toEqual({ x: 2, y: 2, z: 2, e: 2 });
        expect(c.peek(z)).toBe(11);
    });

    test("a write, a notify() and refresh() calls on one effect's deps in one batch run it once", () => {
        const s1 = c.signal(1);
        const m = c.signal({ n: 1 });
        const c1 = c.compute(c => c.get(s1) + 1);
        let runs = 0;
        const e1 = c.effect(c => { c.get(c1); c.get(m); runs++; });
        c.batch(() => {
            c.set(s1, 2);
            c.touch(m);
            c.refresh(e1);
            c.refresh(e1);
            c.refresh(c1);
        });
        expect(runs).toBe(2);
    });

    test("nodes created in a batch run with the values before it, then with the batch's", () => {
        const s1 = c.signal(1);
        const seen: (number | Defect<unknown> | string)[] = [];
        let c1!: Compute<number>;
        c.batch(() => {
            c.set(s1, 2);
            c1 = c.compute(c => c.get(s1) * 10);
            seen.push(c.peek(c1));
            c.effect(s1, v => { seen.push("effect " + v); });
            c.effect(s1, v => { seen.push("defer " + v); }, Mode.Lazy);
            c.root(r => { r.effect(s1, v => { seen.push("root " + v); }); });
        });
        expect(seen).toEqual([10, "effect 1", "root 1", "effect 2", "defer 2", "root 2"]);
        expect(c.peek(c1)).toBe(20);
    });

    test("batch() inside an effect's run queues its writes like the run's own", () => {
        const s1 = c.signal(0);
        const out = c.signal(0);
        const seen: number[] = [];
        c.effect(c => { seen.push(c.get(out)); });
        c.effect(c => {
            const v = c.get(s1);
            c.batch(() => {
                c.set(out, v * 2);
                c.set(out, v * 3);
            });
        });
        c.set(s1, 1);
        expect(seen).toEqual([0, 3]);
    });

    test("flush() inside a batch drains what was queued, and the batch goes on", () => {
        const s1 = c.signal(0);
        const seen: (number | string)[] = [];
        c.effect(c => { seen.push(c.get(s1)); });
        c.batch(() => {
            c.set(s1, 1);
            flush();
            seen.push("mid");
            c.set(s1, 2);
            expect(seen).toEqual([0, 1, "mid"]);
        });
        expect(seen).toEqual([0, 1, "mid", 2]);
    });

    describe("throws", () => {
        test("a throw in the batch fn commits the writes before it, and is rethrown as a PANIC", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const log: number[][] = [];
            c.effect(c => { log.push([c.get(s1), c.get(s2)]); });
            const err = thrown(() => c.batch(() => {
                c.set(s1, 1);
                throw new Error("x");
            }));
            expect(err.type).toBe(Defect.Panic);
            expect(err.error.message).toBe("x");
            expect(err.inner).toBe(null);
            expect(log).toEqual([[0, 0], [1, 0]]);
            c.set(s2, 1);
            expect(log).toEqual([[0, 0], [1, 0], [1, 1]]);
        });

        test("inside a run, a throw in the batch fn reaches the code around it as it is", () => {
            const caught: unknown[] = [];
            const e = c.effect((c) => {
                try {
                    c.batch(() => {
                        throw "b";
                    });
                } catch (err) {
                    caught.push(err);
                }
            });
            expect(caught).toEqual(["b"]);
            c.dispose(e);
        });

        test("a throw in an inner batch caught inside the outer one keeps every write", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const s3 = c.signal(0);
            const log: number[][] = [];
            c.effect(c => { log.push([c.get(s1), c.get(s2), c.get(s3)]); });
            c.batch(() => {
                c.set(s1, 1);
                try {
                    c.batch(() => {
                        c.set(s2, 1);
                        throw "x";
                    });
                } catch (err) { }
                c.set(s3, 1);
            });
            expect(log).toEqual([[0, 0, 0], [1, 1, 1]]);
        });

        test("an updater that throws throws from the batch as it lands: the writes around it land", () => {
            /** Changed 2026-11-30: a queued updater runs as the tick commits, and only loses its own write. */
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const log: number[][] = [];
            c.effect(c => { log.push([c.get(s1), c.get(s2)]); });
            const err = thrown(() => c.batch(() => {
                c.set(s1, () => { throw new Error("u"); });
                c.set(s2, 1);
            }));
            expect(err.type).toBe(Defect.Panic);
            expect(err.error.message).toBe("u");
            expect(err.inner).toBe(null);
            expect(log).toEqual([[0, 0], [0, 1]]);
            expect(c.peek(s1)).toBe(0);
        });

        test("an effect a write notified before a throwing updater runs in that flush, and again on the next write", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            let runs = 0;
            c.effect(s1, () => { runs++; });
            expect(() => c.batch(() => {
                c.set(s1, 1);
                c.set(s2, () => { throw new Error("u"); });
            })).toThrow();
            expect(runs).toBe(2);
            c.set(s1, 2);
            expect(runs).toBe(3);
        });

        test("a signal whose updater threw takes later batched writes", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            expect(() => c.batch(() => {
                c.set(s1, () => { throw new Error("u"); });
                c.set(s2, 1);
            })).toThrow();
            c.batch(() => { c.set(s1, 7); });
            expect(c.peek(s1)).toBe(7);
        });
    });

    describe("flush() inside a run", () => {
        test("flush() in an effect with siblings queued drains nothing more, and the effect lives on", () => {
            const s1 = c.signal(0);
            let errors = 0;
            let runs = 0;
            c.root(r => {
                r.recover(() => { errors++; return true; });
                r.effect(s1, () => { runs++; flush(); });
                r.effect(s1, () => { });
            });
            c.set(s1, 1);
            expect(errors).toBe(0);
            c.set(s1, 2);
            expect(runs).toBe(3);
        });

        test("flush() in a compute leaves its value alone", () => {
            const s1 = c.signal(0);
            let c1!: Compute<number>;
            c.root(r => {
                r.recover(() => true);
                c1 = r.compute(c => { const v = c.get(s1); flush(); return v; });
                r.effect(c => { c.get(c1); });
                r.effect(s1, () => { });
            });
            c.set(s1, 1);
            expect(c.peek(c1)).toBe(1);
        });
    });
});

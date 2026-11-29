import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";
import { flush, Defect } from "#anod-internal";
import type { Compute } from "#anod";

/** Runs fn, and returns what it threw, or null. */
function thrown(fn: any) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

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
        /** Changed 2026-11-23 (snapshot): the queued writes leave one pending value, compared once at the commit. */
        c.batch(() => {
            c.set(s1, 2);
            c.set(s1, 1);
        });
        expect(runs).toBe(1);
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
        const seen: any[] = [];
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
        const seen: any[] = [];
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
        const seen: any[] = [];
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
            const log: any[] = [];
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

        test("a throw in an inner batch caught inside the outer one keeps every write", () => {
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const s3 = c.signal(0);
            const log: any[] = [];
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

        test("an updater that throws throws at its write: the batch fn stops there", () => {
            /** Changed 2026-11-23 (snapshot): an updater runs at the call, so its throw is the writer's. */
            const s1 = c.signal(0);
            const s2 = c.signal(0);
            const log: any[] = [];
            c.effect(c => { log.push([c.get(s1), c.get(s2)]); });
            const err = thrown(() => c.batch(() => {
                c.set(s1, () => { throw new Error("u"); });
                c.set(s2, 1);
            }));
            expect(err.type).toBe(Defect.Panic);
            expect(err.error.message).toBe("u");
            expect(err.inner).toBe(null);
            expect(log).toEqual([[0, 0]]);
            expect(c.peek(s1)).toBe(0);
        });
    });
});

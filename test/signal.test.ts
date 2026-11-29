import { describe, test, expect } from "#test-runner";
import { c } from "#anod";
import type { Signal } from "#anod";

describe("signal", () => {
    test("takes and returns an initial value", () => {
        const s1 = c.signal(1);
        expect(c.peek(s1)).toBe(1); // "Initial value should match"
    });

    test("can be set by passing in a new value", () => {
        const s1 = c.signal(1);
        c.set(s1, 2);
        expect(c.peek(s1)).toBe(2); // "Value should update"
    });

    test("does not propagate if set to equal value", () => {
        const s1 = c.signal(1);
        let count = 0;

        const c1 = c.compute(c => {
            c.get(s1);
            return ++count;
        });

        expect(c.peek(c1)).toBe(1);
        c.set(s1, 1);
        expect(c.peek(c1)).toBe(1); // "Compute count should remain 1"
    });

    test("propagates if set to unequal value", () => {
        const s1 = c.signal(1);
        let count = 0;

        const c1 = c.compute(c => {
            c.get(s1);
            return ++count;
        });

        expect(c.peek(c1)).toBe(1);
        c.set(s1, 2);
        expect(c.peek(c1)).toBe(2); // "Compute count should increment"
    });

    describe("val", () => {
        test("returns the value of a signal", () => {
            const s1 = c.signal(1);
            expect(c.peek(s1)).toBe(1); // "val should return current value"
        });

        test("tracks all val() calls as dependencies", () => {
            const s1 = c.signal(1);
            const s2 = c.signal(2);
            const s3 = c.signal(3);
            let count = 0;

            const c1 = c.compute(c => {
                count++;
                c.get(s1);
                c.get(s2);
                c.get(s3);
            });

            expect(count).toBe(1); // "Initial execution"

            c.set(s1, 5);
            c.peek(c1);
            expect(count).toBe(2); // "Propagates on s1 change"

            c.set(s2, 4);
            c.peek(c1);
            expect(count).toBe(3); // "Propagates on s2 change"

            c.set(s3, 6);
            c.peek(c1);
            expect(count).toBe(4); // "Propagates on s3 change"
        });
    });

    describe("equality", () => {
        test("+0 and -0 are ===: a write of -0 over 0 does not notify", () => {
            const s1 = c.signal(0);
            let runs = 0;
            c.effect(s1, () => { runs++; });
            c.set(s1, -0);
            expect(runs).toBe(1);
        });

        test("NaN is never === NaN: each NaN write notifies", () => {
            const s1 = c.signal(NaN);
            let runs = 0;
            c.effect(s1, () => { runs++; });
            c.set(s1, NaN);
            c.set(s1, NaN);
            expect(runs).toBe(3);
        });

        test("an updater that mutates and returns the same object does not notify", () => {
            const obj = { n: 1 };
            const s1 = c.signal(obj);
            let runs = 0;
            c.effect(s1, () => { runs++; });
            c.set(s1, (o) => {
                o.n = 2;
                return o;
            });
            expect(runs).toBe(1);
            expect(c.peek(s1).n).toBe(2);
        });
    });

    test("a function passed to set() is called as an updater, so a function value must be wrapped", () => {
        const f = () => 42;
        const s1 = c.signal(f);
        expect(c.peek(s1)).toBe(f);
        const g = () => 7;
        c.set(s1, () => g);
        expect(c.peek(s1)).toBe(g);
        c.set(s1, (prev) => prev);
        expect(c.peek(s1)).toBe(g);
    });

    test("a signal outlives the root that created it, and still drives other readers", () => {
        let s1!: Signal<number>;
        const r = c.root(() => { s1 = c.signal(1); });
        c.dispose(r);
        const seen: any[] = [];
        c.effect(s1, (v: any) => { seen.push(v); });
        c.set(s1, 2);
        expect(seen).toEqual([1, 2]);
    });
});

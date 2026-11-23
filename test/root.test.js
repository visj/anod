import { describe, test, expect } from "#test-runner";
import { signal, root, c } from "#anod";

describe("root", () => {
    test("allows subcomputations to escape their parents via nested scope", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run, so its writes land when it returns: the assertions moved out of it. */
        const s1 = signal(0);
        const s2 = signal(0);
        let count = 0;
        root(r => {
            r.effect(c => {
                c.val(s1);
                root(r2 => {
                    r2.effect(c2 => {
                        c2.val(s2);
                        count++;
                    });
                });
            });
        });

        expect(count).toBe(1);
        c.set(s1, 1);
        c.set(s1, 2);

        expect(count).toBe(3); // "New scopes created on s1 updates"
        count = 0;
        c.set(s2, 1);
        expect(count).toBe(3); // "All escaped effects should respond to s2"
    });

    test("does not batch updates within scope", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run, so the writes are made from outside it. */
        const s1 = signal(1);
        let c1;
        root(r => {
            c1 = r.compute(c => c.val(s1));
        });

        expect(c1.get()).toBe(1);
        c.set(s1, 2);
        expect(c1.get()).toBe(2);
        c.set(s1, 3);
        expect(c1.get()).toBe(3);
    });

    test("writes in a root fn land once it returns, as one tick", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run. */
        const s1 = signal(1);
        let c1;
        let seen;
        root(r => {
            c1 = r.compute(c => c.val(s1));
            c.set(s1, 2);
            c.set(s1, 3);
            seen = c1.get();
        });
        expect(seen).toBe(1);
        expect(c1.get()).toBe(3);
    });
});

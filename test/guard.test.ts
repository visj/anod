import { describe, test, expect } from "#test-runner";
import { c } from "#anod";

describe("signal equality", () => {
    test("a write notifies when the value is not === the current one", () => {
        const s = c.signal(5);
        let runs = 0;
        c.effect(s, () => { runs++; });
        /** Changed 2026-11-23 (snapshot): c.set() returns nothing; the runs show the change. */
        c.set(s, 5);
        expect(runs).toBe(1);
        c.set(s, 6);
        expect(runs).toBe(2);
    });

    test("a function in place of false is ignored: writes compare with ===", () => {
        // @ts-expect-error: c.signal() takes no equality fn; this pins that one is ignored
        const s = c.signal({ id: 1 }, (prev: any, next: any) => prev.id === next.id);
        let runs = 0;
        c.effect(s, () => { runs++; });
        c.set(s, { id: 1 });
        expect(runs).toBe(2);
    });

    test("a compute over one field cuts off its readers, in place of an equality function", () => {
        const user = c.signal({ id: 1, name: "a" });
        const name = c.compute(user, (u) => u.name);
        const seen: any[] = [];
        c.effect(name, (n) => { seen.push(n); });
        c.set(user, { id: 2, name: "a" });
        c.set(user, { id: 2, name: "b" });
        expect(seen).toEqual(["a", "b"]);
    });
});

import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";
import { TRACKING } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};

function deferred() {
    let resolve!: (value?: any) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
}

describe("a node that is not tracking registers no deps", () => {

    test("a STABLE spawn that suspends on a loading task after its setup is not subscribed to it when it settles", async () => {
        const s = c.signal(0);
        const d = deferred();
        const src = c.signal(1);
        const task = c.task((c) => {
            const v = c.get(src);
            c.suspend(d.promise, () => v);
        });
        let runs = 0;
        const seen: any[] = [];
        c.spawn((c) => {
            runs++;
            if (c.get(s) === 0) {
                return;
            }
            c.suspend(task, (v) => { seen.push(v); });
        }, Mode.Stable);
        await settle();
        c.set(s, 1);
        d.resolve();
        await settle();
        expect(seen).toEqual([1]);
        expect(runs).toBe(2);
        c.set(src, 2);
        c.peek(task);
        await settle();
        expect(c.peek(task)).toBe(2);
        expect(runs).toBe(2);
    });

    test("a STABLE spawn that suspends on an array of tasks after its setup is not subscribed to them", async () => {
        const s = c.signal(0);
        const a = c.signal(1);
        const b = c.signal(2);
        const ta = c.task((c) => {
            const v = c.get(a);
            c.suspend(Promise.resolve(), () => v);
        });
        const tb = c.task((c) => {
            const v = c.get(b);
            c.suspend(Promise.resolve(), () => v);
        });
        let runs = 0;
        const seen: any[] = [];
        c.spawn((c) => {
            runs++;
            if (c.get(s) === 0) {
                return;
            }
            c.suspend(Promise.resolve(), () => {
                c.suspend([ta, tb], (v) => { seen.push(v); });
            });
        }, Mode.Stable);
        await settle();
        c.set(s, 1);
        await settle();
        expect(seen).toEqual([[1, 2]]);
        expect(runs).toBe(2);
        c.set(a, 3);
        c.set(b, 4);
        await settle();
        expect(runs).toBe(2);
    });

    test("a STABLE spawn subscribes what it suspends on in its first activation", async () => {
        const d = deferred();
        const src = c.signal(1);
        const task = c.task((c) => {
            const v = c.get(src);
            c.suspend(d.promise, () => v);
        });
        let runs = 0;
        const seen: any[] = [];
        c.spawn((c) => {
            runs++;
            c.suspend(task, (v) => { seen.push(v); });
        }, Mode.Stable);
        d.resolve();
        await settle();
        expect(seen).toEqual([1]);
        c.set(src, 2);
        await settle();
        expect(runs).toBe(2);
        expect(seen).toEqual([1, 2]);
    });

    test("c.get() inside a bound compute reads without subscribing", () => {
        const s = c.signal(1);
        const t = c.signal(10);
        let runs = 0;
        const d = c.compute(s, (v, c) => {
            runs++;
            // @ts-expect-error: a bound context declares no get(); this pins its untracked read
            return v + c.get(t);
        });
        c.effect((c) => { c.get(d); });
        c.set(t, 20);
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(c.peek(d)).toBe(22);
    });
});

import { describe, test, expect } from "#test-runner";
import { signal, c, STABLE, TRACKING } from "#anod";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};

function deferred() {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
}

describe("a node that is not tracking registers no deps", () => {
    test("a bound task's c.defer() reads without subscribing, as its c.val() does", async () => {
        const s = signal(0);
        const tok = signal("a");
        let runs = 0;
        const t = c.task(s, async (v, c) => {
            runs++;
            const k = c.defer(tok);
            await c.suspend(Promise.resolve());
            return k + v;
        });
        expect(t.is(TRACKING)).toBe(false);
        await settle();
        expect(t.get()).toBe("a0");
        c.set(tok, "b");
        t.get();
        await settle();
        expect(runs).toBe(1);
        c.set(s, 1);
        t.get();
        await settle();
        expect(t.get()).toBe("b1");
    });

    test("a STABLE task subscribes the deferred deps of its first activation only", async () => {
        const s = signal(0);
        const first = signal("a");
        const later = signal("x");
        let runs = 0;
        const t = c.task(async (c) => {
            runs++;
            const v = c.val(s);
            const k = v === 0 ? c.defer(first) : c.defer(later);
            await c.suspend(Promise.resolve());
            return k + v;
        }, void 0, STABLE);
        await settle();
        expect(t.get()).toBe("a0");
        c.set(first, "b");
        t.get();
        await settle();
        expect(runs).toBe(2);
        c.set(s, 1);
        t.get();
        await settle();
        expect(t.get()).toBe("x1");
        expect(runs).toBe(3);
        c.set(later, "y");
        t.get();
        await settle();
        expect(runs).toBe(3);
    });

    test("a STABLE spawn that awaits a loading task after its setup is not subscribed to it when it settles", async () => {
        const s = signal(0);
        const d = deferred();
        const src = signal(1);
        const task = c.task(async (c) => {
            const v = c.val(src);
            await c.suspend(d.promise);
            return v;
        });
        let runs = 0;
        const seen = [];
        c.spawn(async (c) => {
            runs++;
            if (c.val(s) === 0) {
                return;
            }
            seen.push(await c.suspend(task));
        }, STABLE);
        await settle();
        c.set(s, 1);
        d.resolve();
        await settle();
        expect(seen).toEqual([1]);
        expect(runs).toBe(2);
        c.set(src, 2);
        task.get();
        await settle();
        expect(task.get()).toBe(2);
        expect(runs).toBe(2);
    });

    test("a STABLE spawn that awaits an array of tasks after its setup is not subscribed to them", async () => {
        const s = signal(0);
        const a = signal(1);
        const b = signal(2);
        const ta = c.task(async (c) => {
            const v = c.val(a);
            await c.suspend(Promise.resolve());
            return v;
        });
        const tb = c.task(async (c) => {
            const v = c.val(b);
            await c.suspend(Promise.resolve());
            return v;
        });
        let runs = 0;
        const seen = [];
        c.spawn(async (c) => {
            runs++;
            if (c.val(s) === 0) {
                return;
            }
            await c.suspend(Promise.resolve());
            seen.push(await c.suspend([ta, tb]));
        }, STABLE);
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

    test("a STABLE spawn subscribes what it awaits in its first activation", async () => {
        const d = deferred();
        const src = signal(1);
        const task = c.task(async (c) => {
            const v = c.val(src);
            await c.suspend(d.promise);
            return v;
        });
        let runs = 0;
        const seen = [];
        c.spawn(async (c) => {
            runs++;
            seen.push(await c.suspend(task));
        }, STABLE);
        d.resolve();
        await settle();
        expect(seen).toEqual([1]);
        c.set(src, 2);
        await settle();
        expect(runs).toBe(2);
        expect(seen).toEqual([1, 2]);
    });

    test("c.val() inside a bound compute reads without subscribing", () => {
        const s = signal(1);
        const t = signal(10);
        let runs = 0;
        const d = c.compute(s, (v, c) => {
            runs++;
            return v + c.val(t);
        });
        c.effect((c) => { c.val(d); });
        c.set(t, 20);
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(d.get()).toBe(22);
    });
});

import { describe, test, expect } from "#test-runner";
import { signal, c, Mode } from "#anod";
import { TRACKING } from "#anod-internal";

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
    test("a bound task's c.defer() reads without subscribing, as its c.get() does", async () => {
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
        expect(c.peek(t)).toBe("a0");
        c.set(tok, "b");
        c.peek(t);
        await settle();
        expect(runs).toBe(1);
        c.set(s, 1);
        c.peek(t);
        await settle();
        expect(c.peek(t)).toBe("b1");
    });

    test("a STABLE task subscribes the deferred deps of its first activation only", async () => {
        const s = signal(0);
        const first = signal("a");
        const later = signal("x");
        let runs = 0;
        const t = c.task(async (c) => {
            runs++;
            const v = c.get(s);
            const k = v === 0 ? c.defer(first) : c.defer(later);
            await c.suspend(Promise.resolve());
            return k + v;
        }, void 0, Mode.Stable);
        await settle();
        expect(c.peek(t)).toBe("a0");
        c.set(first, "b");
        c.peek(t);
        await settle();
        expect(runs).toBe(2);
        c.set(s, 1);
        c.peek(t);
        await settle();
        expect(c.peek(t)).toBe("x1");
        expect(runs).toBe(3);
        c.set(later, "y");
        c.peek(t);
        await settle();
        expect(runs).toBe(3);
    });

    test("a STABLE spawn that awaits a loading task after its setup is not subscribed to it when it settles", async () => {
        const s = signal(0);
        const d = deferred();
        const src = signal(1);
        const task = c.task(async (c) => {
            const v = c.get(src);
            await c.suspend(d.promise);
            return v;
        });
        let runs = 0;
        const seen = [];
        c.spawn(async (c) => {
            runs++;
            if (c.get(s) === 0) {
                return;
            }
            seen.push(await c.suspend(task));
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

    test("a STABLE spawn that awaits an array of tasks after its setup is not subscribed to them", async () => {
        const s = signal(0);
        const a = signal(1);
        const b = signal(2);
        const ta = c.task(async (c) => {
            const v = c.get(a);
            await c.suspend(Promise.resolve());
            return v;
        });
        const tb = c.task(async (c) => {
            const v = c.get(b);
            await c.suspend(Promise.resolve());
            return v;
        });
        let runs = 0;
        const seen = [];
        c.spawn(async (c) => {
            runs++;
            if (c.get(s) === 0) {
                return;
            }
            await c.suspend(Promise.resolve());
            seen.push(await c.suspend([ta, tb]));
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

    test("a STABLE spawn subscribes what it awaits in its first activation", async () => {
        const d = deferred();
        const src = signal(1);
        const task = c.task(async (c) => {
            const v = c.get(src);
            await c.suspend(d.promise);
            return v;
        });
        let runs = 0;
        const seen = [];
        c.spawn(async (c) => {
            runs++;
            seen.push(await c.suspend(task));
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
        const s = signal(1);
        const t = signal(10);
        let runs = 0;
        const d = c.compute(s, (v, c) => {
            runs++;
            return v + c.get(t);
        });
        c.effect((c) => { c.get(d); });
        c.set(t, 20);
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(c.peek(d)).toBe(22);
    });
});

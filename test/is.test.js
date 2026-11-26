import { describe, test, expect } from "#test-runner";
import {
    signal,
    root,
    c,
    STABLE,
    TRACKING,
    EAGER,
    LAZY,
    DISPOSED,
    LOADING,
    ERROR,
    REFUSE,
    PANIC
} from "#anod";
import { FLAG_STALE, FLAG_SHIELD, FLAG_MUTABLE } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe("is()", () => {
    test("reads back EAGER; LAZY only applies at creation, and reads as false", () => {
        const s = signal(1);
        const plain = c.compute((cx) => cx.val(s));
        const eager = c.compute((cx) => cx.val(s), void 0, EAGER);
        const deferred = c.compute((cx) => cx.val(s), void 0, LAZY);
        expect([plain.is(EAGER), plain.is(LAZY)]).toEqual([false, false]);
        expect(eager.is(EAGER)).toBe(true);
        expect(deferred.is(LAZY)).toBe(false);
        expect(eager.is(LAZY)).toBe(false);
    });

    test("TRACKING: a node tracks its deps unless it is STABLE", () => {
        const s = signal(1);
        const plain = c.compute((cx) => cx.val(s));
        const stable = c.compute((cx) => cx.val(s), void 0, STABLE);
        expect(plain.is(TRACKING)).toBe(true);
        expect(stable.is(TRACKING)).toBe(false);
    });

    test("JavaScript can pass several options at creation", () => {
        const s = signal(1);
        const n = c.compute((cx) => cx.val(s), void 0, STABLE | EAGER);
        expect([n.is(TRACKING), n.is(EAGER), n.is(LAZY)]).toEqual([false, true, false]);
    });

    test("a bound node never tracks", () => {
        const s = signal(1);
        const n = c.compute(s, (v) => v + 1);
        let inside;
        c.effect(s, (v, cx) => {
            inside = cx.is(TRACKING);
        });
        expect(n.is(TRACKING)).toBe(false);
        expect(inside).toBe(false);
    });

    test("a disposed node is not tracking", () => {
        const s = signal(1);
        const n = c.compute((cx) => cx.val(s));
        n.dispose();
        expect(n.is(TRACKING)).toBe(false);
    });

    test("works on c inside the node's own callback", () => {
        const s = signal(1);
        let seen;
        const n = c.compute((cx) => {
            seen = [cx.is(TRACKING), cx.is(DISPOSED)];
            return cx.val(s);
        });
        n.get();
        expect(seen).toEqual([true, false]);
    });

    test("DISPOSED on computes, effects and roots", () => {
        let child;
        const r = root((cx) => {
            child = cx.effect(() => {});
        });
        const n = c.compute(() => 1);
        expect([r.is(DISPOSED), child.is(DISPOSED), n.is(DISPOSED)]).toEqual([false, false, false]);
        n.dispose();
        r.dispose();
        expect([r.is(DISPOSED), child.is(DISPOSED), n.is(DISPOSED)]).toEqual([true, true, true]);
    });

    test("ERROR on a compute that threw, cleared when it recovers", () => {
        const s = signal(1);
        const n = c.compute((cx) => {
            if (cx.val(s) > 1) {
                throw new Error("boom");
            }
            return cx.val(s);
        });
        expect(n.is(ERROR)).toBe(false);
        c.set(s, 2);
        n.get();
        expect(n.is(ERROR)).toBe(true);
        c.set(s, 1);
        n.get();
        expect(n.is(ERROR)).toBe(false);
    });

    test("LOADING on a task while it waits, then cleared", async () => {
        let resolve;
        const t = c.task(async (cx) => await cx.suspend(new Promise((r) => (resolve = r))));
        expect(t.is(LOADING)).toBe(true);
        resolve(5);
        await settle();
        expect(t.is(LOADING)).toBe(false);
        expect(t.get()).toBe(5);
    });

    test("LOADING on a task a post has written, until the post settles", async () => {
        const t = c.task(() => 1);
        let reject;
        const errors = [];
        const r = root((r) => {
            r.recover((err) => { errors.push(err.error.message); });
            r.post(async (cx) => {
                cx.set(t, 2);
                await new Promise((_, rej) => (reject = rej));
            });
        });
        expect(t.is(LOADING)).toBe(true);
        reject(new Error("failed"));
        await settle();
        expect(t.is(LOADING)).toBe(false);
        /** The post failed, not the task: its value is back, and it has no error. */
        expect([t.is(ERROR), t.get()]).toEqual([false, 1]);
        expect(errors).toEqual(["failed"]);
        r.dispose();
    });

    test("a plain signal has no options or states", () => {
        const s = signal(1);
        expect([s.is(STABLE), s.is(DISPOSED), s.is(LOADING), s.is(ERROR)]).toEqual([false, false, false, false]);
    });

    test("a combined flag is true when any of its bits is set", async () => {
        let resolve;
        const t = c.task(async (cx) => await cx.suspend(new Promise((r) => (resolve = r))));
        expect(t.is(LOADING | ERROR)).toBe(true);
        resolve(1);
        await settle();
        expect(t.is(LOADING | ERROR)).toBe(false);
    });

    test("a flag that is not an option or a state reads as false", () => {
        const s = signal(1);
        const n = c.compute((cx) => cx.val(s));
        n.get();
        c.set(s, 2);
        /** n is stale now, but FLAG_STALE is internal. */
        expect(n.is(FLAG_STALE)).toBe(false);
        /** REFUSE and PANIC are Defect types (1 and 2), not flags. */
        expect(n.is(REFUSE)).toBe(false);
        expect(n.is(PANIC)).toBe(false);
        const r = root(() => {});
        expect(r.is(FLAG_SHIELD)).toBe(false);
        expect(signal(1, false).is(FLAG_MUTABLE)).toBe(false);
    });

    test("nodes have no option setters and no state getters", () => {
        const n = c.compute(() => 1);
        const e = c.effect(() => {});
        const r = root(() => {});
        for (const name of ["stable", "weak", "eager"]) {
            expect(n[name]).toBeUndefined();
            expect(e[name]).toBeUndefined();
        }
        expect("disposed" in n).toBe(false);
        expect("disposed" in e).toBe(false);
        expect("disposed" in r).toBe(false);
        /** c.loading() and c.error() are a context's checks of a sender,
         *  which a compute and an effect are; a root has neither. */
        for (const name of ["loading", "error"]) {
            expect(typeof n[name]).toBe("function");
            expect(typeof e[name]).toBe("function");
            expect(name in r).toBe(false);
        }
    });

    test("TRACKING on effects and actions: a dynamic effect tracks; STABLE, bound and actions do not", () => {
        const s = signal(0);
        const inside = [];
        const nodes = [
            c.effect((cx) => { cx.val(s); }),
            c.effect((cx) => { cx.val(s); }, STABLE),
            c.effect(s, () => {}),
            c.on(s, () => {})
        ];
        c.effect((cx) => { inside.push(cx.is(TRACKING)); }, STABLE);
        expect(nodes.map((n) => n.is(TRACKING))).toEqual([true, false, false, false]);
        /** Not even in its first run, when it subscribes. */
        expect(inside).toEqual([false]);
        expect(s.is(TRACKING)).toBe(false);
    });

    test("STABLE and TRACKING share a bit: is(STABLE) reads as is(TRACKING)", () => {
        const s = signal(0);
        const stable = c.compute((cx) => cx.val(s), void 0, STABLE);
        const dynamic = c.compute((cx) => cx.val(s));
        expect([stable.is(STABLE), dynamic.is(STABLE)]).toEqual([false, true]);
    });

    test("EAGER on an effect does nothing and reads back as false; an action takes no options", () => {
        const s = signal(0);
        const e = c.effect((cx) => { cx.val(s); }, EAGER);
        /** An action's third argument is its args. */
        const a = c.on(s, () => {}, EAGER);
        expect([e.is(EAGER), a.is(EAGER)]).toEqual([false, false]);
    });

    test("sync nodes never read as LOADING, nor ERROR or DISPOSED when fresh", () => {
        const s = signal(1);
        const n = c.compute((cx) => cx.val(s));
        let pending;
        const e = c.effect((cx) => {
            cx.val(n);
            pending = cx.loading();
        });
        const a = c.on(s, () => {});
        for (const node of [n, e, a]) {
            expect([node.is(LOADING), node.is(ERROR), node.is(DISPOSED)]).toEqual([false, false, false]);
        }
        expect(s.is(LOADING)).toBe(false);
        /** c.loading() with no argument asks whether any dep is loading. */
        expect(pending).toBe(false);
    });

    test("a compute that failed, once disposed, reads DISPOSED and not ERROR", () => {
        const s = signal(1);
        const n = c.compute((cx) => { throw cx.val(s); });
        expect(n.is(ERROR)).toBe(true);
        n.dispose();
        expect(n.is(DISPOSED)).toBe(true);
        expect(n.is(ERROR)).toBe(false);
    });
});

import { describe, test, expect, collect, expectCollected } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute, Effect, Subscribe } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe("garbage collection", () => {
    test("should not be collected when referenced", async () => {
        const s1 = c.signal(1);
        let ref!: WeakRef<Compute<number>>;
        c.root((_c) => {
            ref = new WeakRef(_c.compute(c => c.get(s1)));
        });

        // Bind dependencies to ensure bidirectional link exists.
        c.peek(ref.deref()!);

        await new Promise<void>((resolve) => {
            collect(() => {
                expect(ref.deref() !== void 0).toBe(true); // "Active compute should remain"
                resolve();
            });
        });
    });

    test("should be collected when disposed", async () => {
        const s1 = c.signal(1);
        let c1!: WeakRef<Compute<number>>;
        const r = c.root((_c) => {
            c1 = new WeakRef(_c.compute(c => c.get(s1)));
        });

        c.peek(c1.deref()!);

        // Disposing c1 unlinks it from s1, which then holds no reference to it.
        c.dispose(r);

        /** Polls, like the other GC tests: one pass under Bun's conservative
         *  stack scan can still see a stale pointer, depending on what ran
         *  before. A real leak fails either way. */
        await expectCollected([c1]);
    });
});

describe("collection after disposal", () => {
    test("children replaced by an owner's re-runs are collected while a signal they read lives", async () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const refs: (WeakRef<Compute<number>> | WeakRef<Subscribe> | WeakRef<Effect>)[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.get(t);
                refs.push(new WeakRef(cx.compute((cx2) => cx2.get(s))));
                refs.push(new WeakRef(cx.subscribe(s, () => {})));
                refs.push(new WeakRef(cx.effect((cx2) => cx2.get(s))));
            });
        });
        for (let i = 1; i <= 5; i++) {
            c.set(t, i);
        }
        const old = refs.slice(0, refs.length - 3);
        await expectCollected(old);
        expect(old.every((r) => r.deref() === void 0)).toBe(true);
        c.set(s, 1);
    });

    test("a subscription that failed and was disposed is collected while its signal lives", async () => {
        const s = c.signal(0);
        let ref!: WeakRef<Subscribe>;
        c.root((r) => {
            r.recover(() => {});
            ref = new WeakRef(r.subscribe(s, (v) => {
                if (v === 1) {
                    throw "x";
                }
            }));
        });
        c.set(s, 1);
        await expectCollected([ref]);
        expect(ref.deref()).toBe(void 0);
    });

    /** The record of an error a new effect's owners declined is dropped
     *  once the error reaches the caller: it keeps no tree alive. */
    test("a root whose effect fails its first run, unhandled, is collected with its error", async () => {
        let root: WeakRef<object> | null = null;
        let error: WeakRef<object> | null = null;
        (() => {
            try {
                c.root((r) => {
                    root = new WeakRef(r);
                    r.effect(() => {
                        throw new Error("first run");
                    });
                });
            } catch (err) {
                error = new WeakRef(err as object);
            }
        })();
        expect(root).not.toBe(null);
        expect(error).not.toBe(null);
        await expectCollected([root!, error!]);
    });

});

describe("a signal's old values", () => {
    test("the initial value is collected once a write at idle replaces it", async () => {
        let ref;
        const s = (() => {
            const value = { big: true };
            ref = new WeakRef(value);
            return c.signal(value);
        })();
        c.set(s, { big: false });
        await expectCollected([ref]);
        expect(ref.deref()).toBe(void 0);
        expect(c.peek(s).big).toBe(false);
    });

    test("a value a batch committed is collected once a write at idle replaces it", async () => {
        const s = c.signal<{ big: boolean } | null>(null);
        let ref;
        (() => {
            const value = { big: true };
            ref = new WeakRef(value);
            c.batch(() => c.set(s, value));
        })();
        c.set(s, { big: false });
        await expectCollected([ref]);
        expect(ref.deref()).toBe(void 0);
        expect(c.peek(s)!.big).toBe(false);
    });
});

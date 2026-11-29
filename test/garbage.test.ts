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

    test("a root disposed while a shielded spawn waits is collected with its subtree once released", async () => {
        const s = c.signal(0);
        const refs = [];
        let release = null as (() => void) | null;
        (() => {
            const r = c.root((r) => {
                refs.push(new WeakRef(r.subscribe(s, () => {})));
                refs.push(new WeakRef(r.spawn((cx) => {
                    cx.shield(true);
                    cx.get(s);
                    cx.suspend(new Promise<void>((res) => (release = res)), () => { });
                })));
            });
            refs.push(new WeakRef(r));
            c.dispose(r);
        })();
        release!();
        release = null;
        await settle();
        await expectCollected(refs);
        expect(refs.every((r) => r.deref() === void 0)).toBe(true);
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

    /** Regression: a failed effect whose disposal waited for a child's
     *  shield stayed in the engine's list of failed nodes when the wait
     *  was ended by dispose(true) of an owner above it. */
    test("a failed effect held by a shielded child, torn down by its root's dispose(true), is collected", async () => {
        let ref!: WeakRef<Effect>;
        const r = c.root((r) => {
            r.recover(() => {});
            ref = new WeakRef(r.effect((cx) => {
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.suspend(() => {});
                });
                throw "fail";
            }));
        });
        c.dispose(r, true);
        expect(ref.deref()!.is(Status.Disposed)).toBe(true);
        await expectCollected([ref]);
        expect(ref.deref()).toBe(void 0);
    });

    test("a tree ended by c.fatal() is collected while its signal lives", async () => {
        const s = c.signal(0);
        const refs = [];
        (() => {
            const r = c.root((r) => {
                refs.push(new WeakRef(r.effect((cx) => {
                    if (cx.get(s) === 1) {
                        cx.fatal("x");
                    }
                })));
            });
            refs.push(new WeakRef(r));
        })();
        try {
            c.set(s, 1);
        } catch (e) {}
        await expectCollected(refs);
        expect(refs.every((r) => r.deref() === void 0)).toBe(true);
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

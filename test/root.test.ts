import { describe, test, expect, errorsOf, thrown } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Creator, Effect, Root, RootContext } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


describe("root", () => {
    test("allows subcomputations to escape their parents via nested scope", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run, so its writes land when it returns: the assertions moved out of it. */
        const s1 = c.signal(0);
        const s2 = c.signal(0);
        let count = 0;
        c.root(r => {
            r.effect(c => {
                c.get(s1);
                c.root(r2 => {
                    r2.effect(c2 => {
                        c2.get(s2);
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
        const s1 = c.signal(1);
        let c1!: Compute<number>;
        c.root(r => {
            c1 = r.compute(c => c.get(s1));
        });

        expect(c.peek(c1)).toBe(1);
        c.set(s1, 2);
        expect(c.peek(c1)).toBe(2);
        c.set(s1, 3);
        expect(c.peek(c1)).toBe(3);
    });

    test("writes in a root fn land once it returns, as one tick", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run. */
        const s1 = c.signal(1);
        let c1!: Compute<number>;
        let seen;
        c.root(r => {
            c1 = r.compute(c => c.get(s1));
            r.set(s1, 2);
            r.set(s1, 3);
            seen = c.peek(c1);
        });
        expect(seen).toBe(1);
        expect(c.peek(c1)).toBe(3);
    });
});

describe("a root is its own tree", () => {
    test("a root created inside an effect is not owned by it: it outlives the effect's re-runs and disposal", () => {
        const s = c.signal(0);
        const inner = c.signal(0);
        const log: (string | number)[] = [];
        let made = null as Root | null;
        const e = c.effect((cx) => {
            cx.get(s);
            if (made === null) {
                made = cx.root((r) => {
                    r.cleanup(() => log.push("inner-clean"));
                    r.effect((cx2) => log.push(cx2.get(inner)));
                });
            }
        });
        c.set(s, 1);
        c.set(inner, 5);
        c.dispose(e);
        c.set(inner, 6);
        expect(log).toEqual([0, 5, 6]);
        expect(made!.is(Status.Disposed)).toBe(false);
        c.dispose(made!);
        expect(log).toEqual([0, 5, 6, "inner-clean"]);
    });

    test("a root made in a root fn is its own tree: disposing the outer leaves it", () => {
        const log: string[] = [];
        let inner!: Root;
        const r = c.root((r) => {
            inner = r.root((r2) => r2.cleanup(() => log.push("inner")));
            r.cleanup(() => log.push("outer"));
        });
        c.dispose(r);
        expect(log).toEqual(["outer"]);
        expect(inner.is(Status.Disposed)).toBe(false);
        c.dispose(inner);
        expect(log).toEqual(["outer", "inner"]);
    });

    test("a root and an effect on another root's context that a cleanup creates both outlive the teardown", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let inner;
        let free;
        /** Changed 2026-11-29 (dev build): the global c throws in a cleanup, so the free effect is made on a root that isn't running. */
        let other!: RootContext;
        const otherRoot = c.root((r) => {
            other = r;
        });
        const r = c.root((r) => {
            r.effect((cx) => cx.cleanup(() => log.push("child")));
            r.cleanup(() => {
                inner = r.root((r2) => {
                    r2.effect((cx) => log.push("inner" + cx.get(s)));
                });
                free = other.effect((cx) => log.push("free" + cx.get(s)));
            });
        });
        c.dispose(r);
        expect(log).toEqual(["child", "inner0", "free0"]);
        c.set(s, 1);
        expect(log).toEqual(["child", "inner0", "free0", "inner1", "free1"]);
        c.dispose(inner);
        c.dispose(free);
        c.set(s, 2);
        expect(log.length).toBe(5);
        c.dispose(otherRoot);
    });

    test("an effect created on another root's context inside an effect's run is not owned by the run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let outer;
        let inner = null as Effect | null;
        /** Changed 2026-11-29 (dev build): the global c throws in a run, so the effect is made on a root that isn't running. */
        let other!: RootContext;
        const otherRoot = c.root((r) => {
            other = r;
        });
        c.root((r) => {
            outer = r.effect((cx) => {
                cx.get(s);
                if (inner === null) {
                    inner = other.effect((cx2) => {
                        log.push("g" + cx2.get(s));
                    });
                }
            });
        });
        c.set(s, 1);
        c.dispose(outer);
        c.set(s, 2);
        expect(log).toEqual(["g0", "g1", "g2"]);
        expect(inner!.is(Status.Disposed)).toBe(false);
        c.dispose(inner!);
        c.dispose(otherRoot);
    });

    test("an effect created through the root's kept context inside another effect's run belongs to the root", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let keep!: RootContext;
        let made = null as Effect | null;
        const r = c.root((r) => {
            keep = r;
            r.effect((cx) => {
                if (cx.get(s) === 1 && made === null) {
                    made = keep.effect((cx2) => {
                        log.push("made" + cx2.get(s));
                        cx2.cleanup(() => log.push("made-clean"));
                    });
                }
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["made1", "made-clean", "made2"]);
        c.dispose(r);
        expect(log).toEqual(["made1", "made-clean", "made2", "made-clean"]);
        expect(made!.is(Status.Disposed)).toBe(true);
    });
});

describe("a root fn that throws", () => {
    test("the children it made are disposed, its cleanups run once, and root() throws a PANIC", () => {
        const log: string[] = [];
        let e!: Effect;
        const err = thrown(() => c.root((r) => {
            e = r.effect((cx) => cx.cleanup(() => log.push("e")));
            r.cleanup(() => log.push("root"));
            throw new Error("setup");
        }));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("setup");
        expect(err.inner).toBe(null);
        expect(log).toEqual(["e", "root"]);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("with a child whose cleanup throws: root() throws the fn's error first, the cleanup's after", () => {
        const log: string[] = [];
        const err = thrown(() => c.root((r) => {
            r.effect((cx) => cx.cleanup(() => {
                log.push("row");
                throw "cleanup";
            }));
            throw "setup";
        }));
        expect(log).toEqual(["row"]);
        expect(errorsOf(err)).toEqual(["setup", "cleanup"]);
    });

    test("after starting a shield: root() throws at once, and the root goes when the shield ends", async () => {
        let release!: () => void;
        const log: string[] = [];
        const err = thrown(() => c.root((r) => {
            r.cleanup(() => log.push("root-clean"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(new Promise<void>((res) => (release = res)), () => {
                    log.push("done");
                });
            });
            throw "setup-fail";
        }));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("setup-fail");
        expect(log).toEqual([]);
        release();
        await settle();
        expect(log).toEqual(["done", "root-clean"]);
    });

    test("inside a run or a batch, root() passes the raw error to the code around it, and the root is disposed", () => {
        const items = c.signal(0);
        const log: string[] = [];
        const caught: unknown[] = [];
        const made: Root[] = [];
        const attempt = (cx: Creator, name: string) => {
            try {
                cx.root((r) => {
                    made.push(r);
                    r.cleanup(() => log.push(name + " cleanup"));
                    throw "bad " + name;
                });
            } catch (e) {
                caught.push(e);
            }
        };
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(items) === 1) {
                    attempt(cx, "row");
                }
            });
        });
        c.set(items, 1);
        c.batch(() => {
            attempt(c, "batch");
            log.push("batch goes on");
        });
        expect(caught).toEqual(["bad row", "bad batch"]);
        expect(log).toEqual(["row cleanup", "batch goes on", "batch cleanup"]);
        expect(made.map((r) => r.is(Status.Disposed))).toEqual([true, true]);
    });
});

describe("a root fn is a run: its disposals land when it returns", () => {
    test("dispose() of a child in a root fn lands when the fn returns", () => {
        let child!: Effect;
        let seen;
        c.root((r) => {
            child = r.effect(() => {});
            r.dispose(child);
            seen = child.is(Status.Disposed);
        });
        expect(seen).toBe(false);
        expect(child.is(Status.Disposed)).toBe(true);
    });

    test("a root fn that disposes its own root can still create: the teardown lands when the fn returns, its cleanup once", () => {
        const log: (string | boolean)[] = [];
        let r!: Root;
        expect(() => {
            r = c.root((r) => {
                r.cleanup(() => log.push("rc"));
                r.dispose(r);
                log.push(r.is(Status.Disposed));
                r.effect(() => log.push("child"));
            });
        }).not.toThrow();
        expect(log).toEqual([false, "child", "rc"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

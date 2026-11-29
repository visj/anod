import { describe, test, expect, errorsOf } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Effect, Root } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** Runs fn, and returns what it threw, or null. */
function thrown(fn: any) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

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
            c.set(s1, 2);
            c.set(s1, 3);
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
        const log: any[] = [];
        let made: any = null;
        const e = c.effect((cx) => {
            cx.get(s);
            if (made === null) {
                made = c.root((r) => {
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
        expect(made.is(Status.Disposed)).toBe(false);
        c.dispose(made);
        expect(log).toEqual([0, 5, 6, "inner-clean"]);
    });

    test("a root made in a root fn is its own tree: disposing the outer leaves it", () => {
        const log: any[] = [];
        let inner!: Root;
        const r = c.root((r) => {
            inner = c.root((r2) => r2.cleanup(() => log.push("inner")));
            r.cleanup(() => log.push("outer"));
        });
        c.dispose(r);
        expect(log).toEqual(["outer"]);
        expect(inner.is(Status.Disposed)).toBe(false);
        c.dispose(inner);
        expect(log).toEqual(["outer", "inner"]);
    });

    test("a root and an effect on the global c that a cleanup creates both outlive the teardown", () => {
        const s = c.signal(0);
        const log: any[] = [];
        let inner;
        let free;
        const r = c.root((r) => {
            r.effect((cx) => cx.cleanup(() => log.push("child")));
            r.cleanup(() => {
                inner = c.root((r2) => {
                    r2.effect((cx) => log.push("inner" + cx.get(s)));
                });
                free = c.effect((cx) => log.push("free" + cx.get(s)));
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
    });

    test("an effect created on the global c inside another effect's run is not owned by it", () => {
        const s = c.signal(0);
        const log: any[] = [];
        let outer;
        let inner: any = null;
        c.root((r) => {
            outer = r.effect((cx) => {
                cx.get(s);
                if (inner === null) {
                    inner = c.effect((cx2) => {
                        log.push("g" + cx2.get(s));
                    });
                }
            });
        });
        c.set(s, 1);
        c.dispose(outer);
        c.set(s, 2);
        expect(log).toEqual(["g0", "g1", "g2"]);
        expect(inner.is(Status.Disposed)).toBe(false);
        c.dispose(inner);
    });

    test("an effect created through the root's kept context inside another effect's run belongs to the root", () => {
        const s = c.signal(0);
        const log: any[] = [];
        let keep: any;
        let made: any = null;
        const r = c.root((r) => {
            keep = r;
            r.effect((cx) => {
                if (cx.get(s) === 1 && made === null) {
                    made = keep.effect((cx2: any) => {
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
        expect(made.is(Status.Disposed)).toBe(true);
    });
});

describe("a root fn that throws", () => {
    test("the children it made are disposed, its cleanups run once, and root() throws a PANIC", () => {
        const log: any[] = [];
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
        const log: any[] = [];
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
        let release!: (value?: any) => void;
        const log: any[] = [];
        const err = thrown(() => c.root((r) => {
            r.cleanup(() => log.push("root-clean"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(new Promise<any>((res) => (release = res)), () => {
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
        const log: any[] = [];
        const caught: any[] = [];
        const made: any[] = [];
        const attempt = (name: any) => {
            try {
                c.root((r) => {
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
                    attempt("row");
                }
            });
        });
        c.set(items, 1);
        c.batch(() => {
            attempt("batch");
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
            c.dispose(child);
            seen = child.is(Status.Disposed);
        });
        expect(seen).toBe(false);
        expect(child.is(Status.Disposed)).toBe(true);
    });

    test("a root fn that disposes its own root can still create: the teardown lands when the fn returns, its cleanup once", () => {
        const log: any[] = [];
        let r!: Root;
        const err = thrown(() => {
            r = c.root((r) => {
                r.cleanup(() => log.push("rc"));
                c.dispose(r);
                log.push(r.is(Status.Disposed));
                r.effect(() => log.push("child"));
            });
        });
        expect(err).toBe(null);
        expect(log).toEqual([false, "child", "rc"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

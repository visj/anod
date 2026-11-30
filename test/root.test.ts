import { describe, test, expect, errorsOf, thrown } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Creator, Effect, Root } from "#anod";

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

    test("a root made in an effect during a flush can write a signal without disturbing the flush", () => {
        const s = c.signal(0);
        const x = c.signal(0);
        let errors = 0;
        let inner = null as Root | null;
        const r = c.root((r) => {
            r.recover(() => { errors++; return true; });
            r.effect(s, (v, c) => {
                if (v) {
                    inner = c.root((r) => { r.set(x, v); });
                }
            });
            r.effect(s, () => {});
        });
        c.set(s, 1);
        expect(errors).toBe(0);
        expect(c.peek(x)).toBe(1);
        c.dispose(inner!);
        c.dispose(r);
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

    test("a root that a cleanup creates outlives the teardown", () => {
        /** Changed 2026-11-29 (dev build): only a root made in the cleanup is
         *  free of the tree; the global c throws there. */
        const s = c.signal(0);
        const log: string[] = [];
        let inner;
        const r = c.root((r) => {
            r.effect((cx) => cx.cleanup(() => log.push("child")));
            r.cleanup(() => {
                inner = r.root((r2) => {
                    r2.effect((cx) => log.push("inner" + cx.get(s)));
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual(["child", "inner0"]);
        c.set(s, 1);
        expect(log).toEqual(["child", "inner0", "inner1"]);
        c.dispose(inner);
        c.set(s, 2);
        expect(log.length).toBe(3);
    });

    test("an effect created through the root's context inside one of its effects' runs belongs to the root", () => {
        /** Changed 2026-11-29: the root's context is used in its own tree,
         *  from the effect its fn defines, not kept in a variable. */
        const s = c.signal(0);
        const log: string[] = [];
        let made = null as Effect | null;
        const r = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1 && made === null) {
                    made = r.effect((cx2) => {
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

    test("a root made in an effect's run that pulls a stale compute leaves the effect's deps alone", () => {
        const gate = c.signal(false);
        const a = c.signal(1);
        const extra = c.signal(0);
        const x = c.compute((cx) => cx.get(a) * 10);
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            if (cx.get(gate)) {
                cx.get(extra);
            }
            cx.get(a);
            cx.root((r) => {
                r.peek(x);
            });
        });
        c.batch(() => {
            c.set(gate, true);
            c.set(a, 2);
        });
        expect(runs).toBe(2);
        c.set(a, 3);
        expect(runs).toBe(3);
        c.dispose(e);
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
                    // oxlint-disable-next-line anod/no-context-escape -- root() throws, so its context is the only handle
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

describe("root() that throws from the flush after its fn", () => {
    test("a root fn whose write fails a child unhandled: root() throws and the tree is torn down", () => {
        const log: string[] = [];
        const w = c.signal(0);
        const s = c.signal(0);
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.get(w)));
                r.effect((cx) => {
                    if (cx.get(s)) {
                        throw "child";
                    }
                });
                r.set(s, 1);
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("child");
        c.set(w, 1);
        expect(log).toEqual(["watch 0", "root cleanup"]);
    });

    test("a finalizer error that makes root() throw: the tree is torn down too", () => {
        const log: string[] = [];
        const w = c.signal(0);
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.get(w)));
                r.effect((cx) => {
                    cx.finalize(() => {
                        throw "finalizer";
                    });
                    cx.recover(() => log.push("handled"));
                    throw "run";
                });
            })
        );
        expect(err.error).toBe("finalizer");
        c.set(w, 1);
        expect(log).toEqual(["watch 0", "handled", "root cleanup"]);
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

    test("a root disposed by its own effect's first run is torn down once its fn returns, with the children made after", () => {
        let disposedAfterEffect;
        let child!: Effect;
        const r1 = c.root((r) => {
            r.effect((cx) => {
                cx.dispose(r);
            });
            disposedAfterEffect = r.is(Status.Disposed);
            child = r.effect(() => { });
        });
        expect(disposedAfterEffect).toBe(false);
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(child.is(Status.Disposed)).toBe(true);
    });
});

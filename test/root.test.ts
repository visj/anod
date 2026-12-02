import { describe, describeSrc, test, expect, errorsOf, thrown, deferred } from "#test-runner";
import { c, Status } from "#anod";
import { Defect, FLAG_SCOPE, disposeRoot, raise, Root as RootNode, startRoot } from "#anod-internal";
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

describe("reads through a root's c and the global c", () => {
    test("get(), error() and loading() read, in the root's fn and after it, and subscribe nothing", async () => {
        const s = c.signal(1);
        const k = c.compute((c) => c.get(s) * 2);
        const d = deferred<number>();
        const t = c.task(() => d.promise);
        let rootRuns = 0;
        let kept!: RootContext;
        const r = c.root((r) => {
            rootRuns++;
            // oxlint-disable-next-line anod/no-context-escape -- a root's context after its fn
            kept = r;
            expect([r.get(k), r.error(k), r.loading(t), r.loading()]).toEqual([2, null, true, false]);
        });
        c.set(s, 2);
        expect([kept.get(k), c.get(k), c.loading(t), kept.loading(t)]).toEqual([4, 4, true, true]);
        d.resolve(3);
        await settle();
        expect([kept.loading(t), c.get(t), rootRuns]).toEqual([false, 3, 1]);
        c.dispose(r);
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

    test("a deferred fn error that makes root() throw: the tree is torn down too", () => {
        const log: string[] = [];
        const w = c.signal(0);
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.get(w)));
                r.effect((cx) => {
                    cx.defer(() => {
                        throw "deferred fn";
                    });
                    cx.recover(() => log.push("handled"));
                    throw "run";
                });
            })
        );
        expect(err.error).toBe("deferred fn");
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

describe("a nested root's owner", () => {
    test("an error nothing in the inner root handles goes on to the outer root's handlers", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover((e) => {
                log.push("outer:" + e.error);
            });
            r.root((r2) => {
                r2.effect((cx) => {
                    if (cx.get(s) === 1) {
                        throw "boom";
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["outer:boom"]);
    });

    test("the inner root's own handler is asked first: one that takes the error keeps it from the outer's", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover((e) => {
                log.push("outer:" + e.error);
            });
            r.root((r2) => {
                r2.recover((e) => {
                    log.push("inner:" + e.error);
                });
                r2.effect((cx) => {
                    if (cx.get(s) === 1) {
                        throw "boom";
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["inner:boom"]);
    });

    test("made in an effect's run, its errors go to the effect's handlers, and the effect's re-run leaves it alive", () => {
        const s = c.signal(0);
        const trigger = c.signal(0);
        const log: string[] = [];
        let made: Root | undefined;
        c.root((r) => {
            r.effect((cx) => {
                cx.get(trigger);
                cx.recover((e) => {
                    log.push("effect:" + e.error);
                });
                if (made === void 0) {
                    made = cx.root((r2) => {
                        r2.effect((c2) => {
                            if (c2.get(s) === 1) {
                                throw "boom";
                            }
                        });
                    });
                }
            });
        });
        c.set(trigger, 1);
        expect(made!.is(Status.Disposed)).toBe(false);
        c.set(s, 1);
        expect(log).toEqual(["effect:boom"]);
        c.dispose(made!);
    });

    test("a root made on the global c has no owner: an error nothing handles reaches the writer", () => {
        const s = c.signal(0);
        const r = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "boom";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("boom");
        c.dispose(r);
    });

    test("a teardown error of an inner root goes on to the outer root's handlers", () => {
        const log: string[] = [];
        let inner!: Root;
        c.root((r) => {
            r.recover((e) => {
                log.push("outer:" + e.error);
            });
            inner = r.root((r2) => {
                r2.cleanup(() => {
                    throw "teardown";
                });
            });
        });
        c.dispose(inner);
        expect(log).toEqual(["outer:teardown"]);
    });
});

type OwnedFields = { _owner: object | null; _level: number };

describeSrc("a nested root's fields", () => {
    test("a root on the global c has no owner and level -1; one made in a root's or an effect's run has that owner and its level", () => {
        let inRoot!: Root;
        let inEffect!: Root;
        let effect!: Effect;
        let child!: Effect;
        const outer = c.root((r) => {
            inRoot = r.root(() => {});
            effect = r.effect((cx) => {
                inEffect = cx.root((r2) => {
                    child = r2.effect(() => {});
                });
            });
        });
        const f = (x: object) => x as unknown as OwnedFields;
        expect(f(outer)._owner).toBe(null);
        expect(f(outer)._level).toBe(-1);
        expect(f(inRoot)._owner).toBe(outer);
        expect(f(inRoot)._level).toBe(-1);
        expect(f(inEffect)._owner).toBe(effect);
        expect(f(inEffect)._level).toBe(f(effect)._level);
        /** Its effects sit one level below its owner, as the owner's own do. */
        expect(f(child)._level).toBe(f(effect)._level + 1);
        c.dispose(inEffect);
        c.dispose(inRoot);
        c.dispose(outer);
    });

    test("a root made in a compute's run has no owner", () => {
        let made!: Root;
        const k = c.compute((cx) => {
            made = cx.root(() => {});
            return 0;
        });
        c.peek(k);
        expect((made as unknown as OwnedFields)._owner).toBe(null);
        c.dispose(made);
    });

    test("a disposed inner root lets go of its owner", () => {
        let inner!: Root;
        const outer = c.root((r) => {
            inner = r.root(() => {});
        });
        c.dispose(inner);
        expect((inner as unknown as OwnedFields)._owner).toBe(null);
        c.dispose(outer);
    });
});

/** Sets the flag on _flag, which dist renames. */
describeSrc("FLAG_SCOPE on an effect that makes roots and disposes them with disposeRoot()", () => {
    /** An effect that owns no children is flat, and drains after every
     *  level: a scoped effect in a root it is about to dispose runs on
     *  stale state first. FLAG_SCOPE queues it by level. */
    function zombie(flag: number) {
        const selected = c.signal(0);
        const items = c.signal([1, 2]);
        const seen: number[][] = [];
        c.root((r) => {
            const rows = new Map<number, Root>();
            const driver = r.effect(items, (list, e) => {
                for (const [item, row] of rows) {
                    if (list.indexOf(item) === -1) {
                        disposeRoot(row);
                        rows.delete(item);
                    }
                }
                for (const item of list) {
                    if (!rows.has(item)) {
                        rows.set(item, e.root((row) => {
                            row.effect((x) => {
                                seen.push([item, x.get(selected)]);
                                /** Owning a child makes it a scoped effect. */
                                x.effect(() => {});
                            });
                        }));
                    }
                }
            });
            (driver as unknown as { _flag: number })._flag |= flag;
        });
        seen.length = 0;
        c.batch(() => {
            c.set(selected, 1);
            c.set(items, [2]);
        });
        return seen;
    }

    test("with the flag, the effect disposes a root before the root's effects run", () => {
        expect(zombie(FLAG_SCOPE)).toEqual([[2, 1]]);
    });

    test("without it, the removed root's effect runs once more", () => {
        expect(zombie(0)).toEqual([[1, 1], [2, 1]]);
    });
});

describe("disposeRoot", () => {
    test("disposes at once, even in its owner's run, with its children and cleanups", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let made: Root | null = null;
        c.root((r) => {
            r.effect((e) => {
                const v = e.get(s);
                if (made === null) {
                    made = e.root((r2) => {
                        r2.cleanup(() => log.push("cleanup"));
                        r2.effect((x) => {
                            log.push("child " + x.get(s));
                        });
                    });
                } else if (v === 1) {
                    disposeRoot(made);
                    log.push("after dispose");
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["child 0", "cleanup", "after dispose"]);
    });

    test("disposing it twice is a no-op", () => {
        let made!: Root;
        c.root((r) => {
            made = r.root(() => {});
        });
        disposeRoot(made);
        disposeRoot(made);
        expect(made.is(Status.Disposed)).toBe(true);
    });

    test("its teardown error goes to the root's owner's handlers", () => {
        const log: string[] = [];
        let inner!: Root;
        c.root((r) => {
            r.recover((e) => {
                log.push("outer:" + e.error);
            });
            inner = r.root((r2) => {
                r2.cleanup(() => {
                    throw "teardown";
                });
            });
        });
        disposeRoot(inner);
        expect(log).toEqual(["outer:teardown"]);
    });
});

describe("raise", () => {
    test("outside any run, it hands a raw value to the owner's recover handlers as a PANIC", () => {
        const got: Defect[] = [];
        const r = c.root((r) => {
            r.recover((e) => {
                got.push(e);
            });
        });
        raise(r, "boom");
        expect(got.length).toBe(1);
        expect(got[0] instanceof Defect).toBe(true);
        expect(got[0].type).toBe(Defect.Panic);
        expect(got[0].error).toBe("boom");
        c.dispose(r);
    });

    test("it goes up the owners: an inner root without a handler passes it to the outer's", () => {
        const log: string[] = [];
        let inner!: Root;
        const outer = c.root((r) => {
            r.recover((e) => {
                log.push("outer:" + e.error);
            });
            inner = r.root(() => {});
        });
        raise(inner, "boom");
        expect(log).toEqual(["outer:boom"]);
        c.dispose(inner);
        c.dispose(outer);
    });

    test("an effect as the owner: its handlers are asked, and the effect lives on", () => {
        const log: string[] = [];
        let eff!: Effect;
        const r = c.root((r) => {
            eff = r.effect((cx) => {
                cx.recover((e) => {
                    log.push("effect:" + e.error);
                });
            });
        });
        raise(eff, "boom");
        expect(log).toEqual(["effect:boom"]);
        expect(eff.is(Status.Disposed)).toBe(false);
        c.dispose(r);
    });

    test("one that no handler takes is thrown to the caller at idle", () => {
        const r = c.root(() => {});
        const err = thrown(() => raise(r, "boom"));
        expect(err instanceof Defect).toBe(true);
        expect(err.error).toBe("boom");
        expect(r.is(Status.Disposed)).toBe(false);
        c.dispose(r);
    });

    test("the writes a handler makes land before raise() returns", () => {
        const s = c.signal(0);
        const r = c.root((r) => {
            r.recover(() => {
                r.set(s, 1);
            });
        });
        raise(r, "boom");
        expect(c.peek(s)).toBe(1);
        c.dispose(r);
    });

    test("raised in another tree's run, one no handler takes is thrown from that flush to the writer", () => {
        const s = c.signal(0);
        const target = c.root(() => {});
        const r = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    raise(target, "boom");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("boom");
        c.dispose(r);
        c.dispose(target);
    });
});

describe("a library root made at any level", () => {
    test("its effects, and theirs, get a scope queue however deep it starts", () => {
        const s = c.signal(0);
        const log: number[] = [];
        for (const level of [5, 40]) {
            const root = new RootNode(null, level);
            startRoot(root, (r) => {
                r.effect((e) => {
                    const v = e.get(s);
                    e.effect((e2) => {
                        log.push(v);
                        e2.effect(() => {});
                    });
                });
            });
            c.set(s, (n) => n + 1);
            disposeRoot(root);
        }
        expect(log).toEqual([0, 1, 1, 2]);
    });
});

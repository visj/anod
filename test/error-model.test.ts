import { describe, describeDev, describeProd, test, expect, errorsOf, thrown } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { Compute, Effect, EffectReader, Root, RootContext, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


/**
 * Builds a fresh graph and checks it propagates: a signal, a compute
 * and two effects, written to twice. Used after a throwing flush to
 * show the engine was not left in a bad state.
 */
function healthy() {
    const s = c.signal(1);
    const log: string[] = [];
    const r = c.root((r) => {
        const d = r.compute((cx) => cx.get(s) * 2);
        r.effect((cx) => {
            log.push("a" + cx.get(d));
        });
        r.effect((cx) => {
            log.push("b" + cx.get(s));
        });
    });
    c.set(s, 2);
    c.batch(() => {
        c.set(s, 3);
        c.set(s, 4);
    });
    c.dispose(r);
    c.set(s, 5);
    return log;
}
const HEALTHY = ["a2", "b1", "a4", "b2", "a8", "b4"];

/** Whether every entry of a joined Defect's inner is a single Defect. */
function flatInner(err: Defect) {
    if (err.inner === null) {
        return true;
    }
    for (let i = 0; i < err.inner!.length; i++) {
        const e = err.inner![i];
        if (e === null || typeof e !== "object" || e.inner !== null || e === err) {
            return false;
        }
    }
    return true;
}

describe("recover: handled unless the handler throws", () => {
    test("a handler that returns has handled the error, whatever it returns", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        let e!: Effect;
        c.root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            e = r.effect((cx) => {
                cx.recover(() => {
                    seen.push("own");
                    return false;
                });
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["own"]);
        expect(e.is(Status.Disposed)).toBe(false);
    });

    test("a handler that throws replaces the error for the next handler and the owners", () => {
        const seen: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                seen.push("root: " + err.error);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("first: " + (err.error as Error).message);
                    throw "replaced";
                });
                cx.recover((err) => {
                    seen.push("second: " + err.error);
                    throw err;
                });
                throw new Error("original");
            });
        });
        expect(seen).toEqual(["first: original", "second: replaced", "root: replaced"]);
    });

    test("a thrown non-Defect replaces the error as a PANIC", () => {
        let seen = null;
        c.root((r) => {
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.recover(() => {
                    throw "from handler";
                });
                throw new Error("original");
            });
        });
        expect(seen!.type).toBe(Defect.Panic);
        expect(seen!.error).toBe("from handler");
    });

    test("what no handler takes reaches the creator, the replaced error included", () => {
        const err = thrown(() => {
            c.root((r) => {
                r.recover((e) => {
                    throw "from root";
                });
                r.effect(() => {
                    throw new Error("original");
                });
            });
        });
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("from root");
    });
});

describe("failing goes through c", () => {
    test("c.refuse keeps a Defect instead of wrapping it again", () => {
        const s = c.signal(-1);
        const a = c.compute((cx) => {
            const v = cx.get(s);
            return v < 0 ? cx.refuse("neg") : v;
        });
        const b = c.compute((cx) => {
            const err = cx.error(a);
            return err !== null ? cx.refuse(err) : 1;
        });
        expect(c.peek(b)).toBe(c.peek(a));
        expect((c.peek(b) as Defect).type).toBe(Defect.Refuse);
        expect((c.peek(b) as Defect).error).toBe("neg");
    });

    test("c.refuse holds any value, an Error with its stack included", () => {
        const e = new Error("oh no");
        const a = c.compute((cx) => cx.refuse(e));
        expect(c.peek(a).error).toBe(e);
        expect(typeof (c.peek(a).error as Error).stack).toBe("string");
    });

    test("a thrown REFUSE passes on as it is, throwing its error makes a PANIC of it, and a PANIC passes on", () => {
        const a = c.compute((cx) => cx.refuse("neg"));
        const r = c.compute((cx) => {
            throw cx.error(a);
        });
        expect(c.peek(r)).toBe(c.peek(a));
        const b = c.compute((cx) => {
            throw cx.error(a)!.error;
        });
        const d = c.compute((cx) => {
            throw cx.error(b);
        });
        expect(c.peek(b).type).toBe(Defect.Panic);
        expect(c.peek(b).error).toBe("neg");
        expect(c.peek(d)).toBe(c.peek(b));
    });

    test("roots and effects panic, and a subscription's throw is a panic", () => {
        let seen: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                seen.push(err.type + ":" + err.error);
            });
            r.subscribe(r.signal(1), () => {
                throw "action";
            });
            r.effect((cx) => {
                throw "effect";
            });
        });
        expect(seen).toEqual([Defect.Panic + ":action", Defect.Panic + ":effect"]);
    });

});

describe("a REFUSE that reaches an effect is a PANIC", () => {
    test("recover sees a PANIC with the refused error", () => {
        const s = c.signal(1);
        let seen = null;
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                return v < 0 ? cx.refuse("neg") : v;
            });
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.get(a);
            });
        });
        c.set(s, -1);
        expect(seen!.type).toBe(Defect.Panic);
        expect(seen!.error).toBe("neg");
    });

    test("an effect's thrown REFUSE reaches its creator as a PANIC", () => {
        const err = thrown(() => {
            c.effect(() => {
                throw new Defect("expected", Defect.Refuse);
            });
        });
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("expected");
    });

    test("a bound child effect over a refused compute hands its owner's handler a PANIC with the refused error", () => {
        const s = c.signal(-1);
        let seen = null;
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                return v < 0 ? cx.refuse("neg") : v;
            });
            r.effect((cx) => {
                cx.recover((e) => {
                    seen = e;
                    return true;
                });
                cx.effect(a, () => { });
            });
        });
        expect(seen).toEqual(new Defect("neg", Defect.Panic));
    });
});

describe("a teardown released by a shield", () => {
    test("dispose(true) throws what no handler took", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const r1 = c.root((r) => {
            r.cleanup(() => {
                throw new Error("root cleanup");
            });
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(gate, () => { });
            });
        });
        const err = thrown(() => c.dispose(r1, true));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("root cleanup");
        expect(r1.is(Status.Disposed)).toBe(true);
        release();
        await settle();
    });
});

describe("the error methods each context has", () => {
    test("the global c has no refuse, panic or recover", () => {
        // @ts-expect-error: not a method of this context; this pins that it's absent
        // oxlint-disable-next-line anod/no-detached-context-method -- pins that the global c has no such method
        expect(c.refuse).toBe(void 0);
        // @ts-expect-error: not a method of this context; this pins that it's absent
        expect(c.panic).toBe(void 0);
        // @ts-expect-error: not a method of this context; this pins that it's absent
        // oxlint-disable-next-line anod/no-detached-context-method -- pins that the global c has no such method
        expect(c.recover).toBe(void 0);
    });

    test("a compute refuses, a root and an effect do not, none has panic, a subscription has no context", () => {
        let root!: Record<string, unknown>, effect!: Record<string, unknown>, compute!: Record<string, unknown>, args;
        c.root((r) => {
            root = {
                // @ts-expect-error: not a method of this context; this pins that it's absent
                panic: r.panic,
                // @ts-expect-error: not a method of this context; this pins that it's absent
                // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                refuse: r.refuse,
            };
            r.effect((cx) => {
                effect = {
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    panic: cx.panic,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                    refuse: cx.refuse,
                };
            });
            c.peek(r.compute((cx) => {
                compute = {
                    refuse: typeof cx.refuse,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    panic: cx.panic,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                    recover: cx.recover,
                };
            }));
            r.subscribe(r.signal(0), (v, a) => {
                args = a;
            }, "args");
        });
        expect([root.panic, root.refuse]).toEqual([void 0, void 0]);
        expect([effect.panic, effect.refuse]).toEqual([void 0, void 0]);
        expect([compute.refuse, compute.panic, compute.recover]).toEqual(["function", void 0, void 0]);
        expect(args).toBe("args");
    });
});

describe("the engine keeps working after a throwing flush", () => {
    test("after an unhandled panic, whose next error holds only its own", () => {
        const s = c.signal(0);
        c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw new Error("boom");
            }
        });
        expect(thrown(() => c.set(s, 1)).type).toBe(Defect.Panic);
        expect(healthy()).toEqual(HEALTHY);
        const u = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(u) === 1) {
                    throw "two";
                }
            });
        });
        expect(errorsOf(thrown(() => c.set(u, 1)))).toEqual(["two"]);
    });

    test("an error thrown out of a nested write does not blame the node that wrote", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const writer = c.effect((cx) => {
            const v = cx.get(a);
            if (v > 0) {
                cx.set(b, v);
            }
        });
        c.effect((cx) => {
            if (cx.get(b) === 1) {
                throw new Error("downstream");
            }
        });
        const err = thrown(() => c.set(a, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("downstream");
        expect(writer.is(Status.Disposed)).toBe(false);
        c.set(a, 2);
        expect(c.peek(b)).toBe(2);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a new effect whose first run writes what makes another effect throw is not blamed for it", () => {
        const trigger = c.signal(0);
        const s = c.signal(0);
        const runs: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(trigger) === 1) {
                    throw new Error("downstream");
                }
            });
        });
        let creator!: EffectReader;
        try {
            /** Made at idle: the downstream error escapes this call, so
             *  capture the node from its context. */
            c.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- c.effect() throws, so its context is the only handle
                creator = cx;
                runs.push(cx.get(s));
                cx.set(trigger, 1);
            });
        } catch (e) { }
        expect(creator.is(Status.Disposed)).toBe(false);
        c.set(s, 1);
        expect(runs).toEqual([0, 1]);
    });

    test("one failing effect does not starve its siblings, now or on the next write", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let bad!: Effect;
        c.root((r) => {
            r.effect((cx) => {
                log.push("first" + cx.get(s));
            });
            bad = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("middle");
                }
            });
            r.effect((cx) => {
                log.push("last" + cx.get(s));
            });
        });
        log.length = 0;
        const err = thrown(() => c.set(s, 1));
        expect(err.error.message).toBe("middle");
        expect(log).toEqual(["first1", "last1"]);
        expect(bad.is(Status.Disposed)).toBe(true);
        log.length = 0;
        expect(() => c.set(s, 2)).not.toThrow();
        expect(log).toEqual(["first2", "last2"]);
    });

    test("an error in a scoped effect does not stop the flat effects of the same pass", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover(() => {
                log.push("root");
            });
            /** Scoped: it owns a child. */
            r.effect((cx) => {
                cx.effect(() => {});
                if (cx.get(s) === 1) {
                    throw new Error("scoped");
                }
            });
            r.effect((cx) => {
                log.push("flat" + cx.get(s));
            });
        });
        log.length = 0;
        c.set(s, 1);
        expect(log).toContain("root");
        expect(log).toContain("flat1");
    });

    test("a write a failed creation made is not picked up by a later flush, nor overwrites a later write", () => {
        const t = c.signal(0);
        const u = c.signal(0);
        const log: string[] = [];
        c.effect((cx) => {
            log.push("t" + cx.get(t));
        });
        const err = thrown(() =>
            c.effect((cx) => {
                cx.set(t, 1);
                throw "after write";
            })
        );
        expect(err.error).toBe("after write");
        const value = c.peek(t);
        const before = log.slice();
        c.set(u, 1);
        expect(c.peek(t)).toBe(value);
        expect(log).toEqual(before);
        c.set(t, 5);
        expect(c.peek(t)).toBe(5);
    });

    test("an unhandled error in a scoped effect does not leave the flat effects of the pass stale", () => {
        const s = c.signal(0);
        let e2 = 0;
        const r = c.root((r) => {
            /** Scoped: it owns a child. */
            r.effect(s, (v, cx) => {
                cx.effect(() => {});
                if (v === 1) {
                    throw new Error("boom");
                }
            });
            r.effect(s, () => { e2++; });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(e2).toBe(2);
        c.set(s, 2);
        expect(e2).toBe(3);
        c.dispose(r);
    });

    test("an unhandled effect error does not drop a write an effect that ran made in the same flush", () => {
        const s = c.signal(0);
        const out = c.signal(0);
        const r = c.root((r) => {
            r.effect(s, (v, cx) => { cx.set(out, v); });
            r.effect(s, (v) => {
                if (v === 1) {
                    throw new Error("boom");
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(c.peek(out)).toBe(1);
        c.dispose(r);
    });

    test("a recover handler that throws during a flush: the failing effect is still disposed, and its sibling keeps reacting", () => {
        const s = c.signal(0);
        const log: number[] = [];
        let bad!: Effect;
        c.root((r) => {
            r.recover(() => {
                throw new Error("handler boom");
            });
            bad = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(bad.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });
});

describe("what the caller gets", () => {
    test("one effect failing on a panicking compute: the writer gets the compute's very Defect", () => {
        const s = c.signal(0);
        const comp = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "p";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(c.peek(comp));
        expect(err.inner).toBe(null);
        expect(err.type).toBe(Defect.Panic);
    });

    test("two effects failing: the main error is a new Defect, the compute's own value keeps inner null", () => {
        const s = c.signal(0);
        const comp = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "p";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(comp);
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "second";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(c.peek(comp));
        expect((c.peek(comp) as Defect).inner).toBe(null);
        expect(errorsOf(err)).toEqual(["p", "second"]);
        expect(err.type).toBe(Defect.Panic);
        expect(flatInner(err)).toBe(true);
    });

    test("the inner entries are the very Defects the nodes failed with", () => {
        const s = c.signal(0);
        const a = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "a";
            }
            return 0;
        });
        const b = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "b";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(a);
            });
            r.effect((cx) => {
                cx.get(b);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.inner!.length).toBe(1);
        expect(err.inner![0]).toBe(c.peek(b));
    });

    test("two effects failing on the same compute's Defect: it appears once in what the writer gets", () => {
        const s = c.signal(0);
        const comp = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "p";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(comp);
            });
            r.effect((cx) => {
                cx.get(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(c.peek(comp));
        expect(err.inner).toBe(null);
    });

    test("a joined Defect thrown back into a node leaves anod flat again", () => {
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "a";
                }
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "b";
                }
            });
        });
        const joined = thrown(() => c.set(s, 1));
        const t = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    throw joined;
                }
            });
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    throw "c";
                }
            });
        });
        const err = thrown(() => c.set(t, 1));
        expect(errorsOf(err)).toEqual(["a", "b", "c"]);
        expect(flatInner(err)).toBe(true);
    });

    test("errors are counted, not compared: two effects that throw undefined are both in the Defect", () => {
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw void 0;
                }
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw void 0;
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(null);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe(void 0);
        expect(err.inner!.length).toBe(1);
        expect(err.inner![0].error).toBe(void 0);
    });

    test("a root fn that throws a REFUSE it read: c.root() throws a PANIC with the same error", () => {
        const comp = c.compute((cx) => cx.refuse("r"));
        const err = thrown(() =>
            c.root(() => {
                throw c.peek(comp);
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("r");
    });

    test("a root fn that throws, whose cleanup throws: the setup error is main, the cleanup's behind it", () => {
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => {
                    throw "cleanup";
                });
                throw "setup";
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["setup", "cleanup"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
    });

    test("batch(): when the fn and its flush both throw, the fn's error comes first and the writes land", () => {
        const s = c.signal(0);
        const log: number[] = [];
        const e = c.effect((cx) => {
            log.push(cx.get(s));
            if (cx.get(s) === 1) {
                throw "flush error";
            }
        });
        const err = thrown(() =>
            c.batch(() => {
                c.set(s, 1);
                throw "fn error";
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["fn error", "flush error"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect(log).toEqual([0, 1]);
        expect(c.peek(s)).toBe(1);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("a new effect that writes and throws: its own error comes first, its write's flush error behind it", () => {
        const s = c.signal(0);
        c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw "flush error";
            }
        });
        const err = thrown(() =>
            c.effect((cx) => {
                cx.set(s, 1);
                throw "creation error";
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["creation error", "flush error"]);
        expect(c.peek(s)).toBe(1);
    });

    test("two effects writing each other forever: the writer gets a PANIC holding Error('Cycle detected')", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(a);
                if (v > 0) {
                    cx.set(b, v + 1);
                }
            });
            r.effect((cx) => {
                const v = cx.get(b);
                if (v > 0) {
                    cx.set(a, v + 1);
                }
            });
        });
        const err = thrown(() => c.set(a, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBeInstanceOf(Error);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        c.dispose(r);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an updater that throws at idle throws its raw value and writes nothing", () => {
        const s = c.signal(1);
        const log: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        const err = thrown(() => c.set(s, () => {
            throw "u";
        }));
        expect(err).toBe("u");
        expect(c.peek(s)).toBe(1);
        expect(log).toEqual([1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an updater that throws, queued by an effect, is thrown by the flush as a PANIC: only its own write is lost", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const u = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.set(t, () => {
                        throw "updater";
                    });
                    cx.set(u, 7);
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("updater");
        expect(err.inner).toBe(null);
        expect(c.peek(t)).toBe(0);
        /** Changed 2026-11-30: the updater runs as the tick commits, not in the effect's run, which goes on. */
        expect(c.peek(u)).toBe(7);
    });

    test("notify() at idle throws what a reader failed with, and the other readers ran", () => {
        const s = c.signal({ n: 0 });
        const log: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s).n === 1) {
                    throw "n1";
                }
            });
            r.effect((cx) => {
                log.push(cx.get(s).n);
            });
        });
        c.peek(s).n = 1;
        const err = thrown(() => c.touch(s));
        expect(err.error).toBe("n1");
        expect(log).toEqual([0, 1]);
    });
});

describe("c.refuse() without returning its Defect", () => {
    test("a compute and a task still fail with a REFUSE Defect: of what the fn returned", async () => {
        const cm = c.compute((cx) => {
            cx.refuse("x");
            return 5;
        });
        const t = c.task((cx) => {
            cx.suspend(tick(), () => {
                cx.refuse("y");
                return 6;
            });
        });
        c.peek(t);
        await settle();
        for (const [node, value] of [[cm, 5], [t, 6]] as [Compute<number> | Task<number>, number][]) {
            const err = c.peek(node);
            expect(err).toBeInstanceOf(Defect);
            expect((err as Defect).type).toBe(Defect.Refuse);
            expect((err as Defect).error).toBe(value);
            expect(node.is(Status.Error)).toBe(true);
        }
        c.dispose(t);
    });
});

/**
 * A root's context is for the code in its tree. Kept past its fn, and
 * used from a run of another tree, it throws in the development build.
 * In production nothing can tell: what that does is below, and it must
 * not break either tree.
 */
const OUTSIDE = /context from a run outside its tree/;

describeDev("a root's context kept past its fn, used from a run of another tree", () => {
    test("throws, and the tree it is of is left alone", () => {
        const s = c.signal(0);
        let end!: () => void;
        const b = c.root((r) => {
            end = () => {
                r.effect(() => {});
            };
        });
        let error: unknown = null;
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    try {
                        // oxlint-disable-next-line anod/no-foreign-root-context -- pins that the dev build throws
                        end();
                    } catch (err) {
                        error = err;
                    }
                }
            });
        });
        c.set(s, 1);
        expect(String((error as Error).message)).toMatch(OUTSIDE);
        expect(b.is(Status.Disposed)).toBe(false);
    });
});


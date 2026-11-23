import { describe, test, expect, isFatal, errorsOf } from "#test-runner";
import { signal, root, batch, c, REFUSE, PANIC, FATAL, DISPOSED } from "#anod";
import { spawnSync } from "node:child_process";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/**
 * Builds a fresh graph and checks it propagates: a signal, a compute
 * and two effects, written to twice. Used after a throwing flush to
 * prove the engine was not left in a bad state.
 */
function healthy() {
    const s = signal(1);
    const log = [];
    const r = root((r) => {
        const d = r.compute((cx) => cx.val(s) * 2);
        r.effect((cx) => {
            log.push("a" + cx.val(d));
        });
        r.effect((cx) => {
            log.push("b" + cx.val(s));
        });
    });
    c.set(s, 2);
    batch(() => {
        c.set(s, 3);
        c.set(s, 4);
    });
    r.dispose();
    c.set(s, 5);
    return log;
}
const HEALTHY = ["a2", "b1", "a4", "b2", "a8", "b4"];

describe("the global c", () => {
    test("has no refuse, panic, fatal or recover", () => {
        expect(c.refuse).toBe(undefined);
        expect(c.panic).toBe(undefined);
        expect(c.fatal).toBe(undefined);
        expect(c.recover).toBe(undefined);
    });

    test("contexts only have what their table row lists", () => {
        let rc, ec, cc, ac;
        root((r) => {
            rc = r;
            r.effect((cx) => {
                ec = cx;
            });
            r.compute((cx) => {
                cc = cx;
            }).get();
            /** An action (c.on) has no context: its fn gets the value and its args. */
            r.on(signal(0), (v, args) => {
                ac = args;
            }, "args");
        });
        expect(typeof rc.panic).toBe("function");
        expect(typeof rc.fatal).toBe("function");
        expect(rc.refuse).toBe(undefined);
        expect(typeof ec.panic).toBe("function");
        expect(typeof ec.fatal).toBe("function");
        expect(ec.refuse).toBe(undefined);
        expect(typeof cc.refuse).toBe("function");
        expect(typeof cc.panic).toBe("function");
        expect(cc.fatal).toBe(undefined);
        expect(cc.recover).toBe(undefined);
        expect(ac).toBe("args");
        expect(ac.recover).toBe(undefined);
    });
});

describe("the engine keeps working after a throwing flush", () => {
    test("after an unhandled panic thrown to a writer", () => {
        const s = signal(0);
        c.effect((cx) => {
            if (cx.val(s) === 1) {
                throw new Error("boom");
            }
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("after a Fatal, and the next Fatal only holds its own errors", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("one");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
        const t = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(t) === 1) {
                    cx.fatal("two");
                }
            });
        });
        const err2 = thrown(() => c.set(t, 1));
        expect(isFatal(err2)).toBe(true);
        expect(errorsOf(err2)).toEqual(["two"]);
    });

    test("after a Fatal raised in a batch", () => {
        const s = signal(0);
        let r1;
        r1 = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("in batch");
                }
            });
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(r1.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("after c.fatal() called inside a batch fn, the batch throws the Fatal", () => {
        let r1;
        r1 = root(() => {});
        const err = thrown(() =>
            batch(() => {
                r1.fatal("from batch fn");
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["from batch fn"]);
        expect(r1.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("after a batch fn throws, its writes are committed and the error reaches the caller as a PANIC", () => {
        const s = signal(0);
        const seen = [];
        c.effect((cx) => {
            seen.push(cx.val(s));
        });
        const boom = new Error("batch");
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                throw boom;
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(boom);
        expect(err.inner).toBe(null);
        expect(seen).toEqual([0, 1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("after an error thrown out of a nested write, and the writer is not blamed", () => {
        const a = signal(0);
        const b = signal(0);
        let writer;
        let runs = 0;
        writer = c.effect((cx) => {
            const v = cx.val(a);
            if (v > 0) {
                cx.set(b, v);
            }
        });
        c.effect((cx) => {
            runs++;
            if (cx.val(b) === 1) {
                throw new Error("downstream");
            }
        });
        const err = thrown(() => c.set(a, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("downstream");
        expect(writer.is(DISPOSED)).toBe(false);
        c.set(a, 2);
        expect(b.get()).toBe(2);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("after a dispose() that throws", () => {
        const r1 = root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw new Error("cleanup");
                });
            });
        });
        const err = thrown(() => r1.dispose());
        expect(err.type).toBe(PANIC);
        expect(r1.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("after a root() whose setup threw", () => {
        const err = thrown(() =>
            root((r) => {
                r.effect(() => {});
                throw new Error("setup");
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("setup");
        expect(err.inner).toBe(null);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("one failing effect does not starve the others", () => {
    test("siblings before and after it run, now and on the next write", () => {
        const s = signal(0);
        const log = [];
        let bad;
        root((r) => {
            r.effect((cx) => {
                log.push("first" + cx.val(s));
            });
            bad = r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw new Error("middle");
                }
            });
            r.effect((cx) => {
                log.push("last" + cx.val(s));
            });
        });
        log.length = 0;
        const err = thrown(() => c.set(s, 1));
        expect(err.error.message).toBe("middle");
        expect(log).toEqual(["first1", "last1"]);
        expect(bad.is(DISPOSED)).toBe(true);
        log.length = 0;
        expect(() => c.set(s, 2)).not.toThrow();
        expect(log).toEqual(["first2", "last2"]);
    });

    test("several unhandled errors in one flush: the writer gets the first, all are disposed", () => {
        const s = signal(0);
        const e1 = c.effect((cx) => {
            if (cx.val(s) === 1) {
                throw "e1";
            }
        });
        const e2 = c.effect((cx) => {
            if (cx.val(s) === 1) {
                throw "e2";
            }
        });
        let ok = 0;
        c.effect((cx) => {
            cx.val(s);
            ok++;
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("e1");
        expect(e1.is(DISPOSED)).toBe(true);
        expect(e2.is(DISPOSED)).toBe(true);
        expect(ok).toBe(2);
        expect(() => c.set(s, 2)).not.toThrow();
        expect(ok).toBe(3);
    });

    test("an error in a scoped effect does not stop the flat effects of the same pass", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover(() => {
                log.push("root");
            });
            /** Scoped: owns a child. */
            r.effect((cx) => {
                cx.effect(() => {});
                if (cx.val(s) === 1) {
                    throw new Error("scoped");
                }
            });
            r.effect((cx) => {
                log.push("flat" + cx.val(s));
            });
        });
        log.length = 0;
        c.set(s, 1);
        expect(log).toContain("root");
        expect(log).toContain("flat1");
    });
});

describe("recover order and survival", () => {
    test("own handlers in order, then each owner up the chain", () => {
        const s = signal(0);
        const seen = [];
        let mid, leaf;
        const r1 = root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            mid = r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("mid:" + err.error);
                    throw err;
                });
                leaf = cx.effect((cx2) => {
                    cx2.recover((err) => {
                        seen.push("leaf1:" + err.error);
                        throw err;
                    });
                    cx2.recover((err) => {
                        seen.push("leaf2:" + err.error);
                        throw err;
                    });
                    if (cx2.val(s) === 1) {
                        cx2.panic("x");
                    }
                });
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["leaf1:x", "leaf2:x", "mid:x", "root:x"]);
        expect(leaf.is(DISPOSED)).toBe(true);
        /** The error was swallowed by the root: mid did not fail. */
        expect(mid.is(DISPOSED)).toBe(false);
        expect(r1.is(DISPOSED)).toBe(false);
    });

    test("an owner effect that handles a child's error survives and keeps reacting", () => {
        const s = signal(0);
        const t = signal(0);
        let parentRuns = 0;
        let child;
        root((r) => {
            r.effect((cx) => {
                cx.val(t);
                parentRuns++;
                cx.recover(() => {});
                child = cx.effect((cx2) => {
                    if (cx2.val(s) === 1) {
                        throw new Error("child");
                    }
                });
            });
        });
        c.set(s, 1);
        const first = child;
        expect(first.is(DISPOSED)).toBe(true);
        /** Nothing reads s now; the next child must not fail at creation. */
        c.set(s, 2);
        c.set(t, 1);
        expect(parentRuns).toBe(2);
        expect(child).not.toBe(first);
        expect(child.is(DISPOSED)).toBe(false);
    });

    test("a node that handles its own error stays subscribed and runs again", () => {
        const s = signal(0);
        const seen = [];
        let e;
        root((r) => {
            e = r.effect((cx) => {
                cx.recover(() => {
                    seen.push("handled");
                });
                const v = cx.val(s);
                seen.push(v);
                if (v === 1) {
                    throw new Error("x");
                }
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(seen).toEqual([0, 1, "handled", 2]);
        expect(e.is(DISPOSED)).toBe(false);
    });

    test("a handler's c.panic() replaces the error for the owner, and the original is gone", () => {
        let seen = null;
        root((r) => {
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.recover(() => {
                    cx.panic(new TypeError("replaced"));
                });
                throw new Error("original");
            });
        });
        expect(seen.type).toBe(PANIC);
        expect(seen.error).toBeInstanceOf(TypeError);
    });

    test("a handler's c.panic(refused) passes a PANIC, never a REFUSE", () => {
        let seen = null;
        root((r) => {
            const bad = r.compute((cx) => cx.refuse("refused"));
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.recover(() => {
                    throw bad.get();
                });
                throw new Error("original");
            });
        });
        expect(seen.type).toBe(PANIC);
        expect(seen.error).toBe("refused");
    });

    test("an owner's handler that panics: unhandled, it reaches the writer", () => {
        const s = signal(0);
        let e;
        const r1 = root((r) => {
            r.recover(() => {
                r.panic("root handler");
            });
            e = r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw new Error("x");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("root handler");
        expect(e.is(DISPOSED)).toBe(true);
        expect(r1.is(DISPOSED)).toBe(false);
    });

    test("an action's (c.on) error goes to its owner's recover, and the action is disposed", () => {
        const s = signal(0);
        const seen = [];
        let a;
        const r1 = root((r) => {
            r.recover((err) => {
                seen.push(err.type + ":" + err.error);
            });
            const comp = r.compute((cx) => {
                const v = cx.val(s);
                return v === 1 ? cx.refuse("refused") : v;
            });
            a = r.on(comp, () => { });
        });
        c.set(s, 1);
        expect(seen).toEqual([PANIC + ":refused"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(r1.is(DISPOSED)).toBe(false);
        expect(() => c.set(s, 2)).not.toThrow();
    });

    test("an action (c.on) under an effect: the effect's handlers then the root's", () => {
        const s = signal(0);
        const seen = [];
        let e, a;
        root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            e = r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("effect:" + err.error);
                    throw err;
                });
                a = cx.on(s, (v) => {
                    if (v === 1) {
                        throw "act";
                    }
                });
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["effect:act", "root:act"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(e.is(DISPOSED)).toBe(false);
    });
});

describe("Defect identity", () => {
    test("a PANIC keeps its identity through a compute chain to an effect's handler", () => {
        const s = signal(0);
        let seen = null;
        let a;
        root((r) => {
            a = r.compute((cx) => {
                if (cx.val(s) === 1) {
                    cx.panic("deep");
                }
                return 0;
            });
            const b = r.compute((cx) => cx.val(a) + 1);
            const d = r.compute((cx) => {
                try {
                    return cx.val(b) + 1;
                } catch (e) {
                    throw e;
                }
            });
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.val(d);
            });
        });
        c.set(s, 1);
        expect(a.get().type).toBe(PANIC);
        expect(seen).toBe(a.get());
    });

    test("c.refuse() of a PANIC keeps the PANIC as it is", () => {
        const a = c.compute((cx) => cx.panic("p"));
        const b = c.compute((cx) => cx.refuse(cx.rejected(a)));
        expect(b.get()).toBe(a.get());
        expect(b.get().type).toBe(PANIC);
    });

    test("a REFUSE read through c.val() passes on as the same Defect", () => {
        const a = c.compute((cx) => cx.refuse("r"));
        const b = c.compute((cx) => cx.val(a));
        const d = c.compute((cx) => cx.val(b));
        expect(d.get()).toBe(a.get());
        expect(d.get().type).toBe(REFUSE);
    });

    test("a Defect keeps its identity through an await in a task", async () => {
        const a = c.compute((cx) => cx.refuse("r"));
        const t = c.task(async (cx) => {
            await cx.suspend(Promise.resolve());
            return cx.val(a);
        });
        await settle();
        expect(t.get()).toBe(a.get());
    });

    test("a Defect keeps its identity awaited through c.suspend(task)", async () => {
        const src = c.task(async (cx) => {
            await cx.suspend(Promise.resolve());
            return cx.refuse("late");
        });
        const t = c.task(async (cx) => {
            return await cx.suspend(src);
        });
        await settle();
        await settle();
        expect(src.get().type).toBe(REFUSE);
        expect(t.get()).toBe(src.get());
    });

    test("a Defect rejected from a promise passes on unchanged", async () => {
        const a = c.compute((cx) => cx.refuse("r"));
        const d = a.get();
        const t = c.task(async (cx) => {
            return await cx.suspend(Promise.reject(d));
        });
        await settle();
        expect(t.get()).toBe(d);
    });

    test("c.rejected() is null when healthy, the Defect when failed, null again once recovered", () => {
        const s = signal(-1);
        const a = c.compute((cx) => {
            const v = cx.val(s);
            return v < 0 ? cx.refuse("neg") : v;
        });
        const seen = [];
        c.effect((cx) => {
            seen.push(cx.rejected(a));
        });
        c.set(s, 1);
        c.set(s, -2);
        expect(seen.length).toBe(3);
        expect(seen[0].type).toBe(REFUSE);
        expect(seen[1]).toBe(null);
        expect(seen[2].error).toBe("neg");
        expect(seen[2]).not.toBe(seen[0]);
    });

    test("c.rejected() of a failed compute does not throw, and the reader survives", () => {
        const a = c.compute((cx) => {
            throw new Error("e");
        });
        let seen;
        const e = c.effect((cx) => {
            seen = cx.rejected(a);
        });
        expect(seen.type).toBe(PANIC);
        expect(seen.error.message).toBe("e");
        expect(e.is(DISPOSED)).toBe(false);
    });
});

describe("an errored compute recovers", () => {
    test("an effect that survived via its own handler sees the healthy value again", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            const a = r.compute((cx) => {
                const v = cx.val(s);
                if (v === 1) {
                    cx.panic("bad");
                }
                return v * 10;
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("err:" + err.error);
                });
                seen.push(cx.val(a));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(seen).toEqual([0, "err:bad", 20]);
    });

    test("a bound compute fails without its fn on an errored dep, and recovers after", () => {
        const s = signal(0);
        let calls = 0;
        const a = c.compute((cx) => {
            const v = cx.val(s);
            return v === 1 ? cx.refuse("r") : v;
        });
        const b = c.compute(a, (v) => {
            calls++;
            return v + 1;
        });
        expect(b.get()).toBe(1);
        c.set(s, 1);
        expect(b.get()).toBe(a.get());
        expect(calls).toBe(1);
        c.set(s, 2);
        expect(b.get()).toBe(3);
        expect(calls).toBe(2);
    });
});

describe("cleanup and finalize errors", () => {
    test("a cleanup that throws a REFUSE fails the compute's re-run with a PANIC", () => {
        const s = signal(0);
        const bad = c.compute((cx) => cx.refuse("refused"));
        let calls = 0;
        const a = c.compute((cx) => {
            calls++;
            const v = cx.val(s);
            if (v === 0) {
                cx.cleanup(() => {
                    throw bad.get();
                });
            }
            return v;
        });
        expect(a.get()).toBe(0);
        c.set(s, 1);
        const v = a.get();
        expect(v.type).toBe(PANIC);
        expect(v.error).toBe("refused");
        expect(calls).toBe(1);
        c.set(s, 2);
        expect(a.get()).toBe(2);
        expect(calls).toBe(2);
    });

    test("an effect re-run: own handler throws on the cleanup error, so owners get it, the fn does not run, and it is disposed", () => {
        const s = signal(0);
        const seen = [];
        let e;
        let runs = 0;
        root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error.message);
            });
            e = r.effect((cx) => {
                runs++;
                cx.val(s);
                cx.recover((err) => {
                    seen.push("own:" + err.error.message);
                    throw err;
                });
                cx.cleanup(() => {
                    throw new Error("cleanup");
                });
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["own:cleanup", "root:cleanup"]);
        expect(runs).toBe(1);
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("on dispose: the child's own handler, then the root's, and dispose() does not throw", () => {
        const seen = [];
        const r1 = root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("own:" + err.error);
                    throw err;
                });
                cx.cleanup(() => {
                    throw "child cleanup";
                });
            });
        });
        expect(() => r1.dispose()).not.toThrow();
        expect(seen).toEqual(["own:child cleanup", "root:child cleanup"]);
        expect(r1.is(DISPOSED)).toBe(true);
    });

    test("every cleanup and every child runs, and the first error is raised", () => {
        const log = [];
        let e1, e2;
        const r1 = root((r) => {
            r.cleanup(() => {
                log.push("root cleanup");
                throw "root";
            });
            e1 = r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("e1 cleanup");
                    throw "e1";
                });
            });
            e2 = r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("e2 cleanup");
                    throw "e2";
                });
            });
        });
        const err = thrown(() => r1.dispose());
        expect(log).toEqual(["e2 cleanup", "e1 cleanup", "root cleanup"]);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("e2");
        expect(e1.is(DISPOSED)).toBe(true);
        expect(e2.is(DISPOSED)).toBe(true);
    });

    test("a finalizer that throws in a successful run reaches the effect's own handler", () => {
        const seen = [];
        let e;
        root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            e = r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("own:" + err.error);
                });
                cx.finalize(() => {
                    throw "fin";
                });
            });
        });
        expect(seen).toEqual(["own:fin"]);
        expect(e.is(DISPOSED)).toBe(false);
    });

    test("a cleanup error on re-run fails the run before the fn is called", () => {
        /** The teardown error fails the run before the fn is called. */
        const s = signal(0);
        const seen = [];
        let fnRuns = 0;
        root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.effect((cx) => {
                fnRuns++;
                if (cx.val(s) === 1) {
                    throw "fn";
                }
                cx.cleanup(() => {
                    throw "cleanup";
                });
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["cleanup"]);
        expect(fnRuns).toBe(1);
    });
});

describe("fatal in awkward places", () => {
    test("c.fatal() in a cleanup during dispose(): dispose throws a Fatal, no handler asked", () => {
        const seen = [];
        let child;
        const r1 = root((r) => {
            r.recover((err) => {
                seen.push("root");
            });
            child = r.effect((cx) => {
                cx.recover(() => {
                    seen.push("child");
                });
                cx.cleanup(() => {
                    cx.fatal("in dispose");
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    seen.push("sibling cleanup");
                });
            });
        });
        const err = thrown(() => r1.dispose());
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["in dispose"]);
        expect(seen).toEqual(["sibling cleanup"]);
        expect(r1.is(DISPOSED)).toBe(true);
        expect(child.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    /**
     * FAILS. README "Fatal errors": "No handler is asked. Nothing can handle it
     * or stop it." (~line 1080) and "it ends the tree the moment it's called,
     * wherever it's called from". Here the effect's own handler is called with
     * Defect { error: <internal FATAL sentinel {}>, type: PANIC }.
     */
    test("c.fatal() in a finalizer ends the tree", () => {
        const s = signal(0);
        const seen = [];
        const r1 = root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            r.effect((cx) => {
                cx.recover(() => {
                    seen.push("own");
                });
                if (cx.val(s) === 1) {
                    cx.finalize(() => {
                        cx.fatal("from finalize");
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["from finalize"]);
        expect(seen).toEqual([]);
        expect(r1.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() in a recover handler ends the walk: no further handler is asked", () => {
        const s = signal(0);
        const seen = [];
        const r1 = root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("first");
                    cx.fatal(err);
                });
                cx.recover(() => {
                    seen.push("second");
                });
                if (cx.val(s) === 1) {
                    throw "boom";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["boom"]);
        expect(seen).toEqual(["first"]);
        expect(r1.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() at idle on a live root throws the Fatal to its caller", () => {
        let r1;
        const log = [];
        r1 = root((r) => {
            r.cleanup(() => log.push("cleanup"));
        });
        const err = thrown(() => r1.fatal("idle"));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["idle"]);
        expect(r1.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("c.fatal() at idle on an already disposed root still throws a Fatal", () => {
        const r1 = root(() => {});
        r1.dispose();
        const err = thrown(() => r1.fatal("late"));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["late"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("two c.fatal() in the same tree in one flush are both in the Fatal", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("a");
                }
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("b");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        /** The first ends the tree: the second effect never runs again. */
        expect(errorsOf(err)).toEqual(["a"]);
    });

    test("a FATAL comes before an unhandled panic from an earlier node of the same flush, which follows it", () => {
        const s = signal(0);
        c.effect((cx) => {
            if (cx.val(s) === 1) {
                throw "panic first";
            }
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("fatal second");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["fatal second", "panic first"]);
        expect(err.inner[0].type).toBe(PANIC);
        expect(() => c.set(s, 2)).not.toThrow();
    });

    test("a fatal in a deeply nested effect ends the outermost root, and nothing in it runs again", () => {
        const s = signal(0);
        const t = signal(0);
        let runs = 0;
        let leaf;
        const r1 = root((r) => {
            r.effect((cx) => {
                cx.effect((cx2) => {
                    leaf = cx2.effect((cx3) => {
                        if (cx3.val(s) === 1) {
                            cx3.fatal("deep");
                        }
                    });
                });
            });
            r.effect((cx) => {
                cx.val(t);
                runs++;
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(r1.is(DISPOSED)).toBe(true);
        expect(leaf.is(DISPOSED)).toBe(true);
        c.set(t, 1);
        expect(runs).toBe(1);
    });

    test("a fatal in a root created inside an effect ends that inner root", () => {
        /** The inner root() is its own ownership space: "the outermost root() above it". */
        const s = signal(0);
        let outer, inner;
        let outerRuns = 0;
        outer = root((r) => {
            r.effect((cx) => {
                cx.val(s);
                outerRuns++;
                if (inner === void 0) {
                    inner = root((r2) => {
                        r2.effect((cx2) => {
                            if (cx2.val(s) === 1) {
                                cx2.fatal("inner");
                            }
                        });
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(inner.is(DISPOSED)).toBe(true);
        expect(outer.is(DISPOSED)).toBe(false);
    });

    test("a fatal from a compute closing over an effect's c, read by another tree", () => {
        const s = signal(0);
        let ownerTree, readerTree;
        let comp;
        const seen = [];
        ownerTree = root((r) => {
            r.effect((cx) => {
                comp = c.compute((cc) => {
                    if (cc.val(s) === 1) {
                        cx.fatal("closure");
                    }
                    return cc.val(s);
                });
            });
        });
        readerTree = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["closure"]);
        expect(ownerTree.is(DISPOSED)).toBe(true);
        expect(readerTree.is(DISPOSED)).toBe(false);
    });

    test("a Fatal thrown into a new root's caller does not leave the creator's flush broken", () => {
        const s = signal(0);
        const log = [];
        c.effect((cx) => {
            log.push(cx.val(s));
        });
        expect(isFatal(thrown(() => root((r) => r.fatal("x"))))).toBe(true);
        c.set(s, 1);
        expect(log).toEqual([0, 1]);
    });
});

describe("errors under a shield", () => {
    test("a compute error read by an effect owned by a shielded spawn goes to the spawn's handler", async () => {
        const s = signal(0);
        const seen = [];
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        let child;
        root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            const comp = r.compute((cx) => {
                const v = cx.val(s);
                if (v === 1) {
                    cx.panic("comp");
                }
                return v;
            });
            r.spawn(async (cx) => {
                cx.recover((err) => {
                    seen.push("spawn:" + err.error);
                });
                child = cx.effect((cx2) => {
                    cx2.val(comp);
                });
                cx.shield();
                await cx.suspend(gate);
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["spawn:comp"]);
        expect(child.is(DISPOSED)).toBe(true);
        release();
        await settle();
    });

    test("an unhandled error under a shield still reaches the writer", async () => {
        const s = signal(0);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        root((r) => {
            r.spawn(async (cx) => {
                cx.effect((cx2) => {
                    if (cx2.val(s) === 1) {
                        throw new Error("under shield");
                    }
                });
                cx.shield();
                await cx.suspend(gate);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(null);
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("under shield");
        release();
        await settle();
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("errors at creation", () => {
    test("an unhandled error in a nested child at creation reaches root()'s caller once, root disposed", () => {
        const seen = [];
        let r1 = null;
        let cleaned = false;
        const err = thrown(() => {
            r1 = root((r) => {
                r.cleanup(() => {
                    cleaned = true;
                });
                r.effect((cx) => {
                    cx.recover((err) => {
                        seen.push("outer");
                        throw err;
                    });
                    cx.effect(() => {
                        throw "inner";
                    });
                });
            });
        });
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("inner");
        expect(seen).toEqual(["outer"]);
        expect(cleaned).toBe(true);
    });

    test("an error handled by the root during setup lets root() return", () => {
        const seen = [];
        let e;
        const r1 = root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            e = r.effect(() => {
                throw "setup child";
            });
            r.effect(() => {
                seen.push("after");
            });
        });
        expect(seen).toEqual(["setup child", "after"]);
        expect(e.is(DISPOSED)).toBe(true);
        expect(r1.is(DISPOSED)).toBe(false);
    });
});

/** Runs an ES module script in a process of its own, for the cases that end
 *  in an unhandled rejection, and returns its JSON stdout. */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, DISPOSED, FATAL } from ${JSON.stringify(src)};\nconst isFatal = (e) => e !== null && typeof e === "object" && e.type === FATAL; const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    return JSON.parse(out.stdout.trim());
}

describe("fatal in async contexts", () => {
    /**
     * FAILS. README "Fatal errors": "No handler is asked." (~line 1080). A
     * finalizer that runs when an async spawn settles calls c.fatal(): the
     * spawn's own handler is still called, with the internal FATAL sentinel
     * as the error.
     */
    test("c.fatal() in a finalizer of an async spawn asks no handler", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => {
                rejected = isFatal(r) ? errorsOf(r) : "other";
            });
            const seen = [];
            const r1 = root((r) => {
                r.recover(() => { seen.push("root"); });
                r.spawn(async (cx) => {
                    cx.recover(() => { seen.push("own"); });
                    cx.finalize(() => { cx.fatal("fin"); });
                    await cx.suspend(Promise.resolve());
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ seen, disposed: r1.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res.disposed).toBe(true);
        expect(res.rejected).toEqual(["fin"]);
        expect(res.seen).toEqual([]);
    });

    test("c.fatal() in a spawn before its first await reaches root()'s caller, and no handler runs later", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = String(r); });
            const seen = [];
            let errors = null;
            try {
                root((r) => {
                    r.recover(() => { seen.push("root"); });
                    r.spawn(async (cx) => {
                        cx.recover(() => { seen.push("own"); });
                        cx.fatal("sync part");
                        await cx.suspend(Promise.resolve());
                    });
                });
            } catch (e) {
                errors = isFatal(e) ? errorsOf(e) : "other";
            }
            setTimeout(() => {
                console.log(JSON.stringify({ seen, errors, rejected }));
            }, 20);
        `);
        expect(res).toEqual({ seen: [], errors: ["sync part"], rejected: null });
    });
});

describe("a new effect that writes, then throws to its creator", () => {
    /**
     * FAILS. The write the failing first run queued is neither committed nor
     * dropped: it stays in the write queue, and the next unrelated flush
     * applies it. Design comments in src/internal.js: batch() "Commits the
     * writes made before a throw, so no later flush picks them up", and
     * flush() "Writes an aborted drain leaves behind are dropped with their
     * marker". README "c.recover()": what no handler takes "is thrown to
     * whoever started the flush: the write, the creation".
     */
    test("its queued write is not picked up by a later, unrelated flush", () => {
        const t = signal(0);
        const u = signal(0);
        const log = [];
        c.effect((cx) => {
            log.push("t" + cx.val(t));
        });
        const err = thrown(() =>
            c.effect(() => {
                c.set(t, 1);
                throw "after write";
            })
        );
        expect(err.error).toBe("after write");
        const value = t.get();
        const before = log.slice();
        c.set(u, 1);
        expect(t.get()).toBe(value);
        expect(log).toEqual(before);
    });

    /**
     * FAILS. Same cause: a later write at idle is overwritten by the stale
     * write of the failed creation, which the write's own flush drains after
     * assigning. README "Batching": "Without batch, each .set() immediately
     * flushes the reactive graph"; README "Signal" (set): a write sets the
     * value.
     */
    test("a later set() at idle is not overwritten by its stale write", () => {
        const t = signal(0);
        thrown(() =>
            c.effect(() => {
                c.set(t, 1);
                throw "after write";
            })
        );
        c.set(t, 5);
        expect(t.get()).toBe(5);
    });

    test("in a root, the root's disposal flushes it, and the next write wins", () => {
        const t = signal(0);
        thrown(() =>
            root((r) => {
                r.effect((cx) => {
                    cx.set(t, 1);
                    throw "x";
                });
            })
        );
        c.set(t, 5);
        expect(t.get()).toBe(5);
    });
});

describe("more teardown routing", () => {
    test("a compute's cleanup error on dispose goes to its owner effect's handler", () => {
        const seen = [];
        let e;
        root((r) => {
            r.recover((x) => {
                seen.push("root:" + x.error);
            });
            e = r.effect((cx) => {
                cx.recover((x) => {
                    seen.push("effect:" + x.error);
                });
                const k = cx.compute((cc) => {
                    cc.cleanup(() => {
                        throw "compute cleanup";
                    });
                    return 1;
                });
                cx.val(k);
            });
        });
        expect(thrown(() => e.dispose())).toBe(null);
        expect(seen).toEqual(["effect:compute cleanup"]);
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("dispose() of one effect: its own handler takes the cleanup error, nothing is thrown", () => {
        const seen = [];
        let e;
        root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            e = r.effect((cx) => {
                cx.recover((x) => {
                    seen.push("own:" + x.error);
                });
                cx.cleanup(() => {
                    throw "cl";
                });
            });
        });
        expect(thrown(() => e.dispose())).toBe(null);
        expect(seen).toEqual(["own:cl"]);
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("a child's cleanup error on its parent's re-run goes to the parent's run handlers, and the parent re-runs", () => {
        const s = signal(0);
        const seen = [];
        let runs = 0;
        let p;
        root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            p = r.effect((cx) => {
                runs++;
                cx.val(s);
                cx.recover((x) => {
                    seen.push("parent:" + x.error);
                });
                cx.effect((c2) => {
                    c2.cleanup(() => {
                        throw "child";
                    });
                });
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["parent:child"]);
        expect(runs).toBe(2);
        expect(p.is(DISPOSED)).toBe(false);
    });

    test("a failing node handled by its owner is torn down in full: children, then cleanups", () => {
        const s = signal(0);
        const log = [];
        let e, kid;
        root((r) => {
            r.recover(() => log.push("root"));
            e = r.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                kid = cx.effect((c2) => {
                    c2.cleanup(() => log.push("kid cleanup"));
                });
                if (cx.val(s) === 1) {
                    throw "x";
                }
            });
        });
        log.length = 0;
        c.set(s, 1);
        /** The re-run's teardown, then the root's handler, then the disposal. */
        expect(log).toEqual(["kid cleanup", "cleanup", "root", "kid cleanup", "cleanup"]);
        expect(e.is(DISPOSED)).toBe(true);
        expect(kid.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() in a cleanup during dispose(true) of a shielded root throws a Fatal", async () => {
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const r1 = root((r) => {
            r.cleanup(() => r.fatal("forced"));
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(gate);
            });
        });
        const err = thrown(() => r1.dispose(true));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["forced"]);
        expect(r1.is(DISPOSED)).toBe(true);
        release();
        await settle();
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("recover handlers with side effects", () => {
    test("a handler that writes a signal the node reads: the write lands in the same flush", () => {
        const s = signal(0);
        const log = [];
        let e;
        root((r) => {
            e = r.effect((cx) => {
                cx.recover(() => {
                    log.push("h");
                    cx.set(s, 0);
                });
                const v = cx.val(s);
                log.push(v);
                if (v === 1) {
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual([0, 1, "h", 0]);
        expect(e.is(DISPOSED)).toBe(false);
    });

    test("a handler that disposes its own root: no throw, siblings already run, root cleaned up", () => {
        const s = signal(0);
        const log = [];
        let e, r1;
        r1 = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            e = r.effect((cx) => {
                cx.recover(() => {
                    r1.dispose();
                });
                if (cx.val(s) === 1) {
                    throw "x";
                }
            });
            r.effect((cx) => {
                log.push("sib" + cx.val(s));
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(r1.is(DISPOSED)).toBe(true);
        expect(e.is(DISPOSED)).toBe(true);
        expect(log).toContain("root cleanup");
        c.set(s, 2);
        expect(log).not.toContain("sib2");
    });

    test("two readers of a failing compute: the one that handles survives, the other fails the writer", () => {
        const s = signal(0);
        const log = [];
        const k = c.compute((cc) => {
            if (cc.val(s) === 1) {
                cc.panic("k");
            }
            return cc.val(s);
        });
        const e1 = c.effect((cx) => {
            cx.val(k);
        });
        let e2;
        root((r) => {
            e2 = r.effect((cx) => {
                cx.recover(() => log.push("h"));
                cx.val(k);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(k.get());
        expect(e1.is(DISPOSED)).toBe(true);
        expect(e2.is(DISPOSED)).toBe(false);
        expect(log).toEqual(["h"]);
    });

    test("an effect's try/catch rethrow keeps a PANIC's identity", () => {
        const k = c.compute((cc) => cc.panic("id"));
        let seen;
        root((r) => {
            r.recover((e) => {
                seen = e;
            });
            r.effect((cx) => {
                try {
                    cx.val(k);
                } catch (e) {
                    throw e;
                }
            });
        });
        expect(seen).toBe(k.get());
    });
});

describe("creation inside a batch", () => {
    test("an unhandled creation error leaves the batch to its caller", () => {
        const err = thrown(() =>
            batch(() => {
                c.effect(() => {
                    throw "create";
                });
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("create");
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a root whose effect ends it: root() throws the Fatal into the batch fn, and the batch passes it on", () => {
        /** Changed 2026-11-23 (snapshot): root() throws its own tree's FATAL to
         *  its creator, nested or not; the teardown lands when the batch ends. */
        let r1;
        let after = false;
        let torn = false;
        const err = thrown(() =>
            batch(() => {
                r1 = root((r) => {
                    r.cleanup(() => (torn = true));
                    r.effect((cx) => cx.fatal("rb"));
                });
                after = true;
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["rb"]);
        expect(after).toBe(false);
        expect(r1).toBe(void 0);
        expect(torn).toBe(true);
    });
});

describe("follow-ups", () => {
    /**
     * 6a. A compute of tree A that calls a.fatal() when an effect of tree B
     * reads it. FATAL is never a value: the compute is read as the disposed
     * node it is about to be, so B's handler gets the ILLEGAL_READ panic,
     * never Defect { error: <FATAL sentinel {}> }.
     */
    test("c.fatal() in a compute read by another tree: that tree sees a disposed-read panic, not the FATAL sentinel", () => {
        const s = signal(0);
        const seen = [];
        let comp;
        const a = root((r) => {
            comp = r.compute((cx) => {
                if (cx.val(s) === 1) {
                    r.fatal("A");
                }
                return cx.val(s);
            });
        });
        const b = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["A"]);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBeInstanceOf(Error);
        expect(seen[0].error.message).toBe("Cannot read a disposed node or yourself");
        expect(a.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(false);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** 6a, the same compute read inside its own tree: no handler is asked. */
    test("c.fatal() in a compute read by its own tree asks no handler there", () => {
        const s = signal(0);
        const seen = [];
        const a = root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            const comp = r.compute((cx) => {
                if (cx.val(s) === 1) {
                    r.fatal("A");
                }
                return cx.val(s);
            });
            r.effect((cx) => {
                cx.recover(() => {
                    seen.push("own");
                });
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    /**
     * 6b. A c.fatal() in tree C does not swallow a cleanup error of an
     * unrelated tree D in the same flush: D's handler gets it.
     */
    test("a c.fatal() in one tree does not drop a teardown error of another tree", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("C");
                }
            });
        });
        const d = root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.effect((cx) => {
                cx.val(s);
                cx.cleanup(() => {
                    throw "d cleanup";
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["C"]);
        expect(seen).toEqual(["d cleanup"]);
        expect(d.is(DISPOSED)).toBe(false);
    });

    /**
     * 7. Decided 2026-11-19, revised 2026-11-21 (one error shape): when
     * batch()'s fn throws and the flush that commits its writes throws
     * too, the fn's error came first and is the main error, the flush's
     * follows in inner; only a FATAL from the flush goes before it. The
     * writes are committed either way.
     */
    test("batch(): when the fn and its flush both throw, the fn's error comes first, the flush's behind it", () => {
        const s = signal(0);
        const log = [];
        const e = c.effect((cx) => {
            log.push(cx.val(s));
            if (cx.val(s) === 1) {
                throw "flush error";
            }
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                throw "fn error";
            })
        );
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["fn error", "flush error"]);
        expect(err.inner[0].type).toBe(PANIC);
        expect(log).toEqual([0, 1]);
        expect(s.get()).toBe(1);
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("batch(): a FATAL from the flush goes before the fn's error", () => {
        const s = signal(0);
        const r = root((rt) => {
            rt.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("tree ends");
                }
            });
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                throw "fn error";
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["tree ends", "fn error"]);
        expect(err.inner[0].type).toBe(PANIC);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("a new effect that writes and throws: its error comes first, its write's flush error behind it", () => {
        const s = signal(0);
        c.effect((cx) => {
            if (cx.val(s) === 1) {
                throw "flush error";
            }
        });
        const err = thrown(() =>
            c.effect(() => {
                c.set(s, 1);
                throw "creation error";
            })
        );
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["creation error", "flush error"]);
        expect(s.get()).toBe(1);
    });
});

import { describe, test, expect, isFatal, errorsOf } from "#test-runner";
import { signal, root, batch, flush, c, REFUSE, PANIC, FATAL, DISPOSED, ERROR } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, batch, DISPOSED, FATAL, PANIC, REFUSE, ERROR } from ${JSON.stringify(src)};\nconst errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick);

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** Whether every entry of a joined Defect's inner is a single Defect. */
function flatInner(err) {
    if (err.inner === null) {
        return true;
    }
    for (let i = 0; i < err.inner.length; i++) {
        const e = err.inner[i];
        if (e === null || typeof e !== "object" || e.inner !== null || e === err) {
            return false;
        }
    }
    return true;
}

/**
 * Builds a fresh graph and checks it propagates. Used after a throwing
 * flush to prove the engine was not left in a bad state.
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

describe("the shape of what the caller gets", () => {
    /** A lone error is thrown as it is: README "What the caller gets", "the thrown Defect is that error itself, the same object a node failed with". */
    test("one effect failing on a panicking compute: the writer gets the compute's very Defect", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            if (cx.val(s) === 1) cx.panic("p");
            return 0;
        });
        root((r) => {
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(comp.get());
        expect(err.inner).toBe(null);
        expect(err.type).toBe(PANIC);
    });

    /** "The main error is a new object when there are others", docs/1.0-api.md §4: the node's value is never given an inner. */
    test("two effects failing: the main error is a new Defect, the compute's own value keeps inner null", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            if (cx.val(s) === 1) cx.panic("p");
            return 0;
        });
        root((r) => {
            r.effect((cx) => {
                cx.val(comp);
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "second";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(comp.get());
        expect(comp.get().inner).toBe(null);
        expect(errorsOf(err)).toEqual(["p", "second"]);
        expect(err.type).toBe(PANIC);
        expect(flatInner(err)).toBe(true);
    });

    /** "inner holds every other error, in order, each a Defect of its own": the inner entry keeps its identity. */
    test("the inner entries are the very Defects the nodes failed with", () => {
        const s = signal(0);
        const a = c.compute((cx) => {
            if (cx.val(s) === 1) cx.panic("a");
            return 0;
        });
        const b = c.compute((cx) => {
            if (cx.val(s) === 1) cx.panic("b");
            return 0;
        });
        root((r) => {
            r.effect((cx) => {
                cx.val(a);
            });
            r.effect((cx) => {
                cx.val(b);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.inner.length).toBe(1);
        expect(err.inner[0]).toBe(b.get());
    });

    /** "The main error is the first of the highest type": a FATAL after a PANIC is the main error. */
    test("a panic first and a fatal second in one flush: FATAL main, the panic in inner", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "panic";
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("fatal");
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["fatal", "panic"]);
        expect(err.inner[0].type).toBe(PANIC);
        expect(flatInner(err)).toBe(true);
    });

    /** Two fatals and a panic: the first FATAL is the main one, the others follow in order (README "Fatal errors"). */
    test("fatal, panic, fatal: the first FATAL is main, inner is [panic, fatal] in order", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("f1");
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "p";
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("f2");
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["f1", "p", "f2"]);
        expect(err.inner.map((e) => e.type)).toEqual([PANIC, FATAL]);
    });

    /** A raw value thrown in an effect reaches the caller as a PANIC holding it, alone with inner null. */
    test("a raw throw of an Error: the writer gets a PANIC whose error is that very Error", () => {
        const s = signal(0);
        const boom = new Error("boom");
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw boom;
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(boom);
        expect(err.inner).toBe(null);
    });

    /** "Nothing is dropped": an error thrown as undefined still counts as an error and reaches the caller. */
    test("an effect that throws undefined: the writer gets a PANIC whose error is undefined", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw void 0;
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(null);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(void 0);
        expect(err.inner).toBe(null);
    });

    /** Same for null: a PANIC whose error is null. */
    test("an effect that throws null: the writer gets a PANIC whose error is null", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw null;
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(null);
    });

    /** Two errors of undefined both reach the caller: errors are counted, not compared. */
    test("two effects throwing undefined: both are in the thrown Defect", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw void 0;
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw void 0;
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.inner.length).toBe(1);
        expect(err.error).toBe(void 0);
        expect(err.inner[0].error).toBe(void 0);
    });

    /** c.fatal() with no argument: a FATAL whose error is undefined. */
    test("c.fatal() with undefined: the writer gets a FATAL whose error is undefined", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal();
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe(void 0);
        expect(err.inner).toBe(null);
    });

    /** A REFUSE that reaches an effect becomes a PANIC with the same error: README "a handler only ever sees PANIC", and the caller gets that PANIC. */
    test("an effect reading a refused compute, unhandled: the writer gets a PANIC with the refused error", () => {
        const s = signal(0);
        const comp = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : 0));
        root((r) => {
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("r");
        expect(comp.get().type).toBe(REFUSE);
    });
});

describe("no error leaks into a later, unrelated caller", () => {
    /** After a throwing write, the next unrelated write throws nothing: "Throws what the flush collected, as one Defect, and starts over". */
    test("a write after a throwing write throws nothing, and the engine is healthy", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "x";
            });
        });
        expect(thrown(() => c.set(s, 1)).error).toBe("x");
        expect(healthy()).toEqual(HEALTHY);
    });

    /** A set() updater that throws at idle throws its own value, before anything is written (README "What the caller gets"). */
    test("a set() updater that throws at idle throws its raw value, writes nothing, and leaves nothing behind", () => {
        const s = signal(1);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push(cx.val(s));
            });
        });
        const err = thrown(() => c.set(s, () => {
            throw "u";
        }));
        expect(err).toBe("u");
        expect(s.get()).toBe(1);
        expect(log).toEqual([1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** Inside a batch, the updater's throw is a PANIC holding the value (README "What the caller gets"). */
    test("a set() updater that throws in a batch: the batch throws a PANIC holding it, and its fn stops there", () => {
        /** Changed 2026-11-23 (snapshot): an updater runs at the call, so its throw stops the batch fn: the write after it is never made. */
        const s = signal(1);
        const t = signal(1);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push(cx.val(s) + ":" + cx.val(t));
            });
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, () => {
                    throw "u";
                });
                c.set(t, 2);
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("u");
        expect(err.inner).toBe(null);
        expect(log).toEqual(["1:1"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("two updaters that throw in one batch: the first stops the batch fn, the second never runs", () => {
        /** Changed 2026-11-23 (snapshot): an updater runs at the call, so the first throw stops the batch fn. */
        const s = signal(1);
        const t = signal(1);
        const err = thrown(() =>
            batch(() => {
                c.set(s, () => {
                    throw "u1";
                });
                c.set(t, () => {
                    throw "u2";
                });
            })
        );
        expect(errorsOf(err)).toEqual(["u1"]);
        expect(flatInner(err)).toBe(true);
    });

    /** A batch fn that throws a raw value: a PANIC holding it (README "What the caller gets"), and its writes before the throw are committed. */
    test("a batch fn that throws: a PANIC holding the value, the writes made before it land", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push(cx.val(s));
            });
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                throw "fn";
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("fn");
        expect(log).toEqual([0, 1]);
        expect(thrown(() => c.set(s, 2))).toBe(null);
    });

    /** The batch fn's own error came first; an effect failing in its flush comes after it. */
    test("a batch fn that throws after a write that fails an effect: the fn's error is main, the effect's behind it", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "effect";
            });
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                throw "fn";
            })
        );
        expect(errorsOf(err)).toEqual(["fn", "effect"]);
    });

    /** A root fn that throws a raw value at idle: a PANIC holding it. */
    test("a root fn that throws a raw value: root() throws a PANIC holding it, the root's cleanups ran", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("cleanup"));
                throw "setup";
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("setup");
        expect(log).toEqual(["cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** The setup error comes first, the teardown's errors after it (README "What the caller gets"). */
    test("a root fn that throws, whose cleanup throws: setup error main, cleanup error behind it", () => {
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => {
                    throw "cleanup";
                });
                throw "setup";
            })
        );
        expect(errorsOf(err)).toEqual(["setup", "cleanup"]);
    });

    test("a root fn whose write fails two effects of another root: root() throws both, flat, and the root lives on", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run: its write lands when it returns, so nothing is thrown into the fn, and the root is not torn down ("c" never runs). */
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "a";
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "b";
            });
        });
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => {
                    throw "c";
                });
                c.set(s, 1);
            })
        );
        expect(errorsOf(err)).toEqual(["a", "b"]);
        expect(flatInner(err)).toBe(true);
    });

    /** A creation error the creator catches inside a root fn does not reach root()'s caller a second time. */
    test("a root fn that catches a child's creation error: root() returns, and nothing leaks into the next write", () => {
        let caught = null;
        root((r) => {
            caught = thrown(() =>
                r.effect(() => {
                    throw "child";
                })
            );
        });
        expect(caught.error).toBe("child");
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
    });

    /** A batch fn that catches a nested root()'s error: the batch does not throw it again. */
    test("a batch fn that catches a nested root()'s setup error: the batch returns", () => {
        let caught = null;
        const err = thrown(() =>
            batch(() => {
                caught = thrown(() =>
                    root(() => {
                        throw "inner";
                    })
                );
            })
        );
        expect(caught).not.toBe(null);
        expect(err).toBe(null);
    });

    /** A runaway loop of writes stops with "Cycle detected" as a PANIC (README "What the caller gets"), and the engine recovers. */
    test("two effects writing each other forever: the writer gets a PANIC holding a Cycle Error, the engine is healthy", () => {
        const a = signal(0);
        const b = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(a)) cx.set(b, cx.val(a) + 1);
            });
            r.effect((cx) => {
                if (cx.val(b)) cx.set(a, cx.val(b) + 1);
            });
        });
        const err = thrown(() => c.set(a, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error instanceof Error).toBe(true);
        expect(err.error.message).toBe("Cycle detected");
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("teardown errors, in order", () => {
    /** "A cleanup that throws doesn't stop the rest ... the caller gets the others after it", README c.cleanup(): cleanups run last registered first. */
    test("dispose() of a root with two failing cleanups: the first to run is main, the other behind it", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => {
                log.push("c1");
                throw "c1";
            });
            r.cleanup(() => {
                log.push("c2");
                throw "c2";
            });
        });
        const err = thrown(() => r.dispose());
        expect(log).toEqual(["c2", "c1"]);
        expect(errorsOf(err)).toEqual(["c2", "c1"]);
    });

    /** FIXED 2026-11-22, was BUG: a later teardown stage's 2nd+ errors are put before its 1st when an earlier stage failed. Root cause: src/internal.js:4320 callAll() suppresses each later error as it happens and returns the first, which clearRun() (src/internal.js:4429, first()) only suppresses afterwards, behind them (clearOwned() does the same for children). README "What the caller gets": "inner holds every other error, in order". */
    test("dispose() of a root whose child's cleanup and two own cleanups throw: errors in the order they happened", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => {
                log.push("rc1");
                throw "rc1";
            });
            r.cleanup(() => {
                log.push("rc2");
                throw "rc2";
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("child");
                    throw "child";
                });
            });
        });
        const err = thrown(() => r.dispose());
        expect(log).toEqual(["child", "rc2", "rc1"]);
        expect(errorsOf(err)).toEqual(["child", "rc2", "rc1"]);
    });

    /** Children go last created first; their errors keep that order. */
    test("dispose() of a root whose two children's cleanups throw and its own: B, A, own", () => {
        const r = root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "A";
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "B";
                });
            });
            r.cleanup(() => {
                throw "own";
            });
        });
        expect(errorsOf(thrown(() => r.dispose()))).toEqual(["B", "A", "own"]);
    });

    /** The first teardown error goes to the handlers; the others go to the caller, without asking a handler (README c.cleanup()). */
    test("dispose() of a root whose handler takes the first of two cleanup errors: dispose() throws the second alone", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((e) => seen.push(e.error));
            r.cleanup(() => {
                throw "c1";
            });
            r.cleanup(() => {
                throw "c2";
            });
        });
        const err = thrown(() => r.dispose());
        expect(seen).toEqual(["c2"]);
        expect(err.error).toBe("c1");
        expect(err.inner).toBe(null);
    });

    /** A failed effect's teardown error reaches the caller without asking a handler, behind the run's error (README "It never replaces an error"). */
    test("an effect that fails unhandled, whose cleanup throws: run error main, cleanup error behind, handler asked once", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => {
                seen.push(e.error);
                throw e;
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["run"]);
        expect(errorsOf(err)).toEqual(["run", "cleanup"]);
    });

    /** A finalizer that throws in a run that failed reaches the caller after the run's error (README c.finalize()). */
    test("a run that fails with a finalizer that throws, unhandled: run error main, finalizer behind", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.finalize(() => {
                        throw "fin";
                    });
                    throw "run";
                }
            });
        });
        expect(errorsOf(thrown(() => c.set(s, 1)))).toEqual(["run", "fin"]);
    });

    /** "It never replaces an error ... no handler is asked about the cleanup's": the handler takes the run's error, the writer gets the finalizer's alone. */
    test("a run that fails with a throwing finalizer, its own handler takes the run error: the writer gets the finalizer's", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => seen.push(e.error));
                if (cx.val(s) === 1) {
                    cx.finalize(() => {
                        throw "fin";
                    });
                    throw "run";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["run"]);
        expect(err.error).toBe("fin");
        expect(err.inner).toBe(null);
    });

    /** Two finalizers that throw in a successful run: the first fails the run, the second goes to the caller (README c.finalize()). */
    test("two throwing finalizers of a successful run, handled by the effect: the writer gets the second", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => seen.push(e.error));
                if (cx.val(s) === 1) {
                    cx.finalize(() => {
                        throw "f1";
                    });
                    cx.finalize(() => {
                        throw "f2";
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["f1"]);
        expect(err.error).toBe("f2");
    });

    /** A c.fatal() in a cleanup during dispose(): FATAL first, the other cleanup's error behind it, no handler (README "Fatal errors"). */
    test("a root cleanup that calls the root's c.fatal() during dispose(): FATAL main, the other cleanup's error behind", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((e) => seen.push(e.error));
            r.cleanup(() => {
                r.fatal("F");
            });
            r.cleanup(() => {
                throw "x";
            });
        });
        const err = thrown(() => r.dispose());
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["F", "x"]);
        expect(seen).toEqual([]);
    });

    /** A compute's cleanups: the first error fails its re-run; a second goes to the caller (README c.cleanup(): "the caller gets the others after it"). */
    test("a compute whose two cleanups throw on its re-run, read by an effect with a handler: the handler gets the first, the writer the second", () => {
        const s = signal(0);
        const seen = [];
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            cx.cleanup(() => {
                throw "c1";
            });
            cx.cleanup(() => {
                throw "c2";
            });
            return v;
        });
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => seen.push(e.error));
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["c2"]);
        expect(err.error).toBe("c1");
    });
});

describe("c.fatal() inside a root fn at idle", () => {
    /** FIXED 2026-11-22, was BUG: a root's own c.fatal() in its fn at idle tears the tree down at once and throws the FATAL into the fn, so a catch there swallows it and root() returns. Root cause: src/internal.js:1931 RootProto.fatal flushes whenever IDLE, without the waits(this) check that startCompute/startEffect use; startRoot's "a c.fatal() waited for the fn to unwind" flush is never reached. README "Fatal errors": "Its tree is torn down, once the code running in it has unwound: the outermost root() above it" and "catching that changes nothing". */
    test("a root fn that calls its own c.fatal() and catches it: the cleanup runs after the fn, root() throws the FATAL", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("cleanup"));
                try {
                    r.fatal("F");
                } catch (e) {
                    log.push("caught");
                }
                log.push("after");
            })
        );
        expect(log).toEqual(["caught", "after", "cleanup"]);
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("F");
    });

    /** Control: the same through a child effect's run defers as documented. */
    test("control: a child effect in the root fn that calls the root's c.fatal(): the teardown waits for the fn, root() throws", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("cleanup"));
                r.effect(() => {
                    try {
                        r.fatal("F");
                    } catch (e) {
                        log.push("caught");
                    }
                });
                log.push("after");
            })
        );
        expect(log).toEqual(["caught", "after", "cleanup"]);
        expect(isFatal(err)).toBe(true);
    });

    test("a root fn that ends another tree: the c.fatal() call stops the fn's code, the teardown lands when the fn returns, root() throws the FATAL", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run: the other tree's teardown lands when it returns, and root() throws the FATAL; the call itself throws only the stop signal. */
        const log = [];
        const other = root((r) => {
            r.cleanup(() => log.push("other"));
        });
        let caught = null;
        const err = thrown(() =>
            root(() => {
                caught = thrown(() => other.fatal("F"));
                log.push("after");
            })
        );
        expect(log).toEqual(["after", "other"]);
        expect(caught).not.toBe(null);
        expect(isFatal(caught)).toBe(false);
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("F");
    });
});

describe("fatal shapes", () => {
    /** c.fatal() given a Defect escalates its error (types/internal.d.ts fatal()). */
    test("c.fatal() given a REFUSE Defect: the FATAL holds its error", () => {
        const s = signal(0);
        const comp = c.compute((cx) => cx.refuse("r"));
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal(comp.get());
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("r");
        expect(err.inner).toBe(null);
    });

    /** c.fatal(null): a FATAL whose error is null. */
    test("c.fatal(null): a FATAL whose error is null", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal(null);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe(null);
    });

    /** A FATAL's tree teardown errors come after it, no handler asked (README "Fatal errors"). */
    test("c.fatal() in an effect whose sibling's and root's cleanups throw: FATAL main, both cleanup errors behind, no handler", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e.error));
            r.cleanup(() => {
                throw "root";
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "sib";
                });
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("F");
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["F", "sib", "root"]);
        expect(seen).toEqual([]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** "c.fatal(x) ends its tree at once, no handler asked": a handler on an outer effect is not asked about the c.fatal(). */
    test("a handler that calls c.fatal(): no further handler is asked, the writer gets the FATAL alone", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push("root:" + e.error));
            r.effect((cx) => {
                cx.recover((e) => {
                    seen.push("own:" + e.error);
                    r.fatal("F");
                });
                if (cx.val(s) === 1) throw "x";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["own:x"]);
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("F");
    });

    test("a FATAL another tree raises in reaction to a task's write after an await: the task settles, the FATAL is an unhandled rejection", () => {
        /** Changed 2026-11-23 (snapshot): the step's write lands with its settle, and an error of that deferred tick is never thrown back into the writer. Isolated, as the rejection fails a test runner. */
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push([e.type].concat(errorsOf(e))));
            const s = signal(0);
            root((r) => {
                r.effect((cx) => {
                    if (cx.val(s) === 1) cx.fatal("f");
                });
            });
            let task;
            root((r) => {
                task = r.task(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    cx.set(s, 1);
                    return 1;
                });
            });
            setTimeout(() => console.log(JSON.stringify({ error: task.is(ERROR), value: task.get(), seen })), 20);
        `);
        expect(out).toEqual({ error: false, value: 1, seen: [[FATAL, "f"]] });
    });
});

describe("joined Defects that come back into nodes", () => {
    /** Decided 2026-11-22, was UNSURE: two effects failing with the very same Defect (both read one panicking compute): the caller gets it twice, as main and in inner. docs/1.0-api.md §4 "No error appears twice" — does that cover one error that failed two nodes? */
    test("two effects failing on the same compute's Defect: it appears once in what the writer gets", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            if (cx.val(s) === 1) cx.panic("p");
            return 0;
        });
        root((r) => {
            r.effect((cx) => {
                cx.val(comp);
            });
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(comp.get());
        expect(err.inner).toBe(null);
    });

    /** The joined Defect leaving anod again is flattened (docs/1.0-api.md §4 "inner is flat"). */
    test("an effect that throws a joined Defect, unhandled, with another failure: the writer gets one flat Defect", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "a";
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "b";
            });
        });
        const joined = thrown(() => c.set(s, 1));
        const t = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(t) === 1) throw joined;
            });
            r.effect((cx) => {
                if (cx.val(t) === 1) throw "c";
            });
        });
        const err = thrown(() => c.set(t, 1));
        expect(errorsOf(err)).toEqual(["a", "b", "c"]);
        expect(flatInner(err)).toBe(true);
    });

    /** Decided 2026-11-22, was UNSURE: a root() or batch() fn that throws a REFUSE Defect (one it read from a compute) reaches the caller as a REFUSE, while an effect's run turns a REFUSE into a PANIC. README "What the caller gets": a root()/batch() fn's throw is "a PANIC holding the value thrown". Should a REFUSE become a PANIC here too? */
    test("a root fn that throws a REFUSE it read: root() throws a PANIC with the same error", () => {
        const comp = c.compute((cx) => cx.refuse("r"));
        const err = thrown(() =>
            root(() => {
                throw comp.get();
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("r");
    });
});

describe("errors of a settle at idle", () => {
    /** A settle at idle is a transaction: what no handler takes goes to whoever called reject() (README "Recovery"), joined with the run's finalizer error behind it. */
    test("reject() at idle of a callback spawn whose finalizer throws: reject() throws run error main, finalizer behind", () => {
        let rej;
        root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => {
                    throw "fin";
                });
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        const err = thrown(() => rej("x"));
        expect(errorsOf(err)).toEqual(["x", "fin"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** The spawn's own handler takes the run's error; the finalizer's still reaches the caller, alone. */
    test("reject() at idle, the spawn's handler takes it, its finalizer throws: reject() throws the finalizer's error alone", () => {
        let rej;
        const seen = [];
        root((r) => {
            r.spawn((cx) => {
                cx.recover((e) => seen.push(e.error));
                cx.finalize(() => {
                    throw "fin";
                });
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        const err = thrown(() => rej("x"));
        expect(seen).toEqual(["x"]);
        expect(err.error).toBe("fin");
        expect(err.inner).toBe(null);
    });

    /** resolve() at idle whose finalizer throws in a successful run: the run fails with it, a PANIC (README c.finalize()). */
    test("resolve() at idle whose finalizer throws, unhandled: resolve() throws a PANIC holding it, the spawn is disposed", () => {
        let res;
        let sp;
        root((r) => {
            sp = r.spawn((cx) => {
                cx.finalize(() => {
                    throw "fin";
                });
                cx.suspend((resolve) => {
                    res = resolve;
                });
            });
        });
        const err = thrown(() => res(1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("fin");
        expect(sp.is(DISPOSED)).toBe(true);
    });

    /** A settle at idle that throws leaves nothing for the next caller. */
    test("after reject() at idle threw, an unrelated write throws nothing", () => {
        let rej;
        root((r) => {
            r.spawn((cx) => {
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        expect(thrown(() => rej("x")).error).toBe("x");
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
    });

    /** A rejected task's reader that fails unhandled: whoever settled it gets the error (README "Recovery"). */
    test("reject() at idle of a task whose two readers fail unhandled: reject() throws the rejection", () => {
        let rej;
        let task;
        root((r) => {
            task = r.task((cx) => {
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (!cx.pending(task)) cx.val(task);
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (!cx.pending(task)) {
                    cx.val(task);
                }
            });
        });
        const err = thrown(() => rej("t"));
        expect(err).not.toBe(null);
        expect(err.error).toBe("t");
        expect(errorsOf(err).every((e) => e === "t")).toBe(true);
        expect(task.get().error).toBe("t");
    });
});

describe("unhandled rejections", () => {
    /** An async spawn that fails after an await, no handler: an unhandled rejection with that Defect, once (README "Recovery"). */
    test("a spawn whose run fails after an await and whose finalizer throws: one rejection holding both, in order", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push(errorsOf(e)));
            root((r) => {
                r.spawn(async (cx) => {
                    cx.finalize(() => { throw "fin"; });
                    await cx.suspend(Promise.resolve());
                    throw "x";
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual([["x", "fin"]]);
    });

    /** A FATAL from a spawn's step after an await is thrown into the async fn; uncaught, it is an unhandled rejection (README "Fatal errors"). */
    test("a spawn's c.fatal() after an await, uncaught: one unhandled rejection with the FATAL and its tree's teardown error", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push([e.type].concat(errorsOf(e))));
            root((r) => {
                r.cleanup(() => { throw "root-cleanup"; });
                r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    cx.fatal("F");
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual([[4, "F", "root-cleanup"]]);
    });

    /** FIXED 2026-11-21, was BUG: a teardown error of a disposal that waited for a guarded await's hold is collected at idle with no flush to throw it, so it leaks into the next unrelated write/creation. Root cause: src/internal.js:6650 releaseHold() runs from a promise reaction outside any transaction; unshield -> replay -> disposeHeld -> raise() (src/internal.js:6840) -> collect() puts it in ERRORS, and replay returns at `disposed === top` (src/internal.js:6793) without a flush. (In the same path, an EffectProto._settle reached at idle drops its error: `!IDLE` check at src/internal.js:3620.) README c.suspend(): "A re-run or disposal they cause waits until the continuation's synchronous code has run ... and follows at once"; "Throws what the flush collected ... and starts over" — an error must go to the flush that had it, never to an unrelated caller. */
    /** Fixed 2026-11-21: the release runs as a transaction, so its error is
     *  thrown out of the promise reaction (the next test) and no later
     *  flush picks it up. Isolated, as that rejection fails a test runner. */
    test("a disposal held by a guarded await whose cleanup throws: an unrelated later creation throws nothing", () => {
        const out = runIsolated(`
            process.on("unhandledRejection", () => {});
            let resolveP;
            const p = new Promise((r) => (resolveP = r));
            const log = [];
            let sp;
            root((r) => {
                sp = r.spawn(async (cx) => {
                    cx.cleanup(() => { log.push("cleanup"); throw "cleanup-err"; });
                    await cx.suspend(p);
                    log.push("continued");
                });
            });
            p.then(() => sp.dispose());
            resolveP(1);
            setTimeout(() => {
                const s = signal(0);
                const caught = [];
                try { root((r) => { r.effect((cx) => { cx.val(s); }); }); } catch (e) { caught.push("root"); }
                try { c.set(s, 1); } catch (e) { caught.push("set"); }
                console.log(JSON.stringify({ log, caught }));
            }, 20);
        `);
        expect(out).toEqual({ log: ["continued", "cleanup"], caught: [] });
    });

    /** Decided 2026-11-22 (bug 43.9): a hold ends at the step's next
     *  suspend or its settle, which anod sees. A raw await after a guarded
     *  one is not a step end, so a disposal of the node waits for it, for
     *  good if it never settles. dispose(true) waits for nothing. */
    test("a disposal held by a guarded await, then a raw await that never settles: it waits, and dispose(true) ends it", async () => {
        let resolveP;
        const p = new Promise((r) => (resolveP = r));
        const log = [];
        let sp;
        root((r) => {
            sp = r.spawn(async (cx) => {
                cx.cleanup(() => log.push("cleanup"));
                await cx.suspend(p);
                log.push("continued");
                await new Promise(() => {});
            });
        });
        p.then(() => sp.dispose());
        resolveP(1);
        await new Promise((r) => setTimeout(r, 10));
        expect(log).toEqual(["continued"]);
        expect(sp.is(DISPOSED)).toBe(false);
        sp.dispose(true);
        expect(log).toEqual(["continued", "cleanup"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    /** Decided with the fix above: an unhandled rejection from the release,
     *  as a shield's settle gives. The dispose() caller has returned already. */
    test("a disposal held by a guarded await whose cleanup throws: its error is an unhandled rejection", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push(errorsOf(e)));
            let resolveP;
            const p = new Promise((r) => (resolveP = r));
            let sp;
            root((r) => {
                sp = r.spawn(async (cx) => {
                    cx.cleanup(() => { throw "cleanup-err"; });
                    await cx.suspend(p);
                });
            });
            p.then(() => sp.dispose());
            resolveP(1);
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual([["cleanup-err"]]);
    });
});

describe("a shielded node's failure whose replay flushes", () => {
    /** FIXED 2026-11-21, was BUG: a shielded spawn that fails unhandled while its owner's re-run waits: the nested flush that replays the owner throws the spawn's teardown error out of endRun, and the run's own error is lost. Root cause: src/internal.js:7179 endRun() calls replay(owner) in a finally before `return error`; replay() flushes (src/internal.js:6803) inside the settle's transaction, and that flush's throwCollected() unwinds endRun, so the unhandled error it was about to return is never collected. README "Recovery": what no handler takes "goes to whoever called the callback's resolve or reject"; "Nothing is dropped". */
    test("reject() of a shielded spawn whose owner re-run waits, with a throwing cleanup: reject() throws the run error, the cleanup's behind", () => {
        let rej;
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("E" + cx.val(s));
                cx.spawn((c2) => {
                    c2.shield();
                    c2.cleanup(() => {
                        throw "cleanup-err";
                    });
                    c2.suspend((res, reject) => {
                        rej = reject;
                    });
                });
            });
        });
        c.set(s, 1);
        const reject = rej;
        const err = thrown(() => reject("run-err"));
        expect(log).toEqual(["E0", "E1"]);
        expect(errorsOf(err)).toEqual(["run-err", "cleanup-err"]);
    });

    /** Control: without the waiting owner re-run there is no nested flush, and both errors arrive. */
    test("control: the same with no owner re-run waiting: reject() throws run error main, cleanup error behind", () => {
        let rej;
        root((r) => {
            r.effect((cx) => {
                cx.spawn((c2) => {
                    c2.shield();
                    c2.cleanup(() => {
                        throw "cleanup-err";
                    });
                    c2.suspend((res, reject) => {
                        rej = reject;
                    });
                });
            });
        });
        const err = thrown(() => rej("run-err"));
        expect(errorsOf(err)).toEqual(["run-err", "cleanup-err"]);
    });
});

/** These were action tests: the action that had cleanups and a context is an effect now. */
describe("effects without children: cleanups and c.panic()", () => {
    /** A cleanup that throws fails the effect's next run, and its error goes to the owner; the second cleanup's error goes to the caller. */
    test("an effect whose two cleanups throw on its re-run: the owner's handler gets the first, the writer the second, the effect is disposed", () => {
        const s = signal(0);
        const seen = [];
        let act;
        root((r) => {
            r.recover((e) => seen.push(e.error));
            act = r.effect((cx) => {
                cx.val(s);
                cx.cleanup(() => {
                    throw "a";
                });
                cx.cleanup(() => {
                    throw "b";
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["b"]);
        expect(err.error).toBe("a");
        expect(act.is(DISPOSED)).toBe(true);
    });

    /** An effect that fails, taken by its owner, whose cleanup throws on its teardown: the caller gets the cleanup's error, no handler asked about it. */
    test("an effect that fails with a cleanup that throws: the owner's handler gets the run error only, the writer the cleanup's", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e.error));
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["run"]);
        expect(err.error).toBe("cleanup");
        expect(err.inner).toBe(null);
    });

    /** dispose() of a root with an effect whose cleanup throws: dispose() throws it. */
    test("dispose() of a root whose effect's cleanup throws: dispose() throws a PANIC holding it", () => {
        const r = root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "ac";
                });
            });
        });
        const err = thrown(() => r.dispose());
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("ac");
    });

    /** An effect's c.panic() of a REFUSE: a PANIC with the same error (README c.panic()). */
    test("an effect's c.panic() of a refused compute's Defect, unhandled: the writer gets a PANIC with the same error", () => {
        const s = signal(0);
        const comp = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : 0));
        root((r) => {
            r.effect((cx) => {
                const err = cx.rejected(comp);
                if (err !== null) cx.panic(err);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("r");
    });
});

describe("dispose(true) errors", () => {
    /** dispose(true) runs the teardown in full; its errors reach the caller in the order they happened (README shield / "What the caller gets"). */
    test("dispose(true) of a locked root whose spawn's and own cleanups throw: spawn's main, root's behind", () => {
        const r = root((r) => {
            r.cleanup(() => {
                throw "rootc";
            });
            r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    throw "spc";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        expect(errorsOf(thrown(() => r.dispose(true)))).toEqual(["spc", "rootc"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** The in-flight finalizer runs before the cleanups (README c.finalize()), so its error comes first. */
    test("dispose(true) of a locked root whose spawn's finalizer and cleanup throw: finalizer's main, cleanup's behind", () => {
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                cx.finalize(() => {
                    throw "fin";
                });
                cx.cleanup(() => {
                    throw "spc";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        expect(errorsOf(thrown(() => r.dispose(true)))).toEqual(["fin", "spc"]);
    });

    /** dispose(true) whose cleanup ends another tree: the FATAL is main (README "Fatal errors"). */
    test("dispose(true) of a locked root whose cleanup ends another tree with a failing cleanup: FATAL main, then in order", () => {
        const other = root((r) => {
            r.cleanup(() => {
                throw "other";
            });
        });
        const r = root((r) => {
            r.cleanup(() => {
                throw "own";
            });
            r.cleanup(() => {
                other.fatal("F");
            });
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(new Promise(() => {}));
            });
        });
        const err = thrown(() => r.dispose(true));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["F", "own", "other"]);
    });
});

describe("nested transactions", () => {
    /** A creation error the batch fn catches is not thrown again by the batch. */
    test("a batch fn that catches an effect's creation error: the batch returns, the error was given once", () => {
        let caught = null;
        const err = thrown(() =>
            batch(() => {
                caught = thrown(() =>
                    root((r) =>
                        r.effect(() => {
                            throw "x";
                        })
                    )
                );
            })
        );
        expect(caught.error).toBe("x");
        expect(err).toBe(null);
    });

    /** Uncaught, the creation error and the effect's teardown error reach the batch's caller, in order. */
    test("a batch fn whose effect creation fails with a cleanup that throws, uncaught: run error main, cleanup behind", () => {
        const err = thrown(() =>
            batch(() => {
                root((r) =>
                    r.effect((cx) => {
                        cx.cleanup(() => {
                            throw "c";
                        });
                        throw "x";
                    })
                );
            })
        );
        expect(errorsOf(err)).toEqual(["x", "c"]);
    });

    /** flush() inside a batch drains now and throws to the batch fn; the batch does not throw the same errors again. */
    test("a batch fn that calls flush() and catches its error: the batch returns", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "a";
            });
        });
        let caught = null;
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                caught = thrown(() => flush());
            })
        );
        expect(caught.error).toBe("a");
        expect(err).toBe(null);
    });

    /** A root() made in an effect run whose fn throws: the effect fails with a PANIC holding the value; the inner root's teardown error goes to the writer, as it has no owner. */
    test("a root() in an effect whose fn throws and whose cleanup throws: the effect's handler gets the setup error, the writer the cleanup's", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e.error));
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    root((r2) => {
                        r2.cleanup(() => {
                            throw "inner-cleanup";
                        });
                        throw "inner";
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["inner"]);
        expect(err.error).toBe("inner-cleanup");
    });
});

describe("c.fatal() from an abort listener", () => {
    /** Control: with a cleanup, clearRun() sees the ended tree and the fn does not run. */
    test("control: the same with a cleanup registered: the fn does not run again", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.cleanup(() => log.push("cleanup" + v));
                cx.controller().signal.addEventListener("abort", () => {
                    log.push("abort" + v);
                    try {
                        r.fatal("F" + v);
                    } catch (e) {
                        /** see above */
                    }
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(log).toEqual(["run0", "abort0", "cleanup0"]);
        expect(errorsOf(err)).toEqual(["F0"]);
    });

});

describe("handlers and the errors they see", () => {
    /** A handled error in one tree and a FATAL in another: the writer gets the FATAL alone (handled errors are not reported). */
    test("one tree's error taken by its handler, another tree's c.fatal(): the writer gets the FATAL alone", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e.error));
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "a";
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("F");
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["a"]);
        expect(err.type).toBe(FATAL);
        expect(err.inner).toBe(null);
    });

    /** A handler that disposes another tree whose cleanup throws: that teardown error goes to the writer. */
    test("a root handler that disposes another tree with a failing cleanup: the writer gets that cleanup's error", () => {
        const s = signal(0);
        const other = root((r) => {
            r.cleanup(() => {
                throw "oc";
            });
        });
        root((r) => {
            r.recover(() => other.dispose());
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "a";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("oc");
        expect(err.inner).toBe(null);
        expect(other.is(DISPOSED)).toBe(true);
    });

    /** An effect's own handler that writes the signal it reads: it re-runs in the same flush; its next failure, unhandled at last, reaches the writer alone. */
    test("an own handler that takes the first failure and writes the dep: the second failure reaches the writer", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => {
                    seen.push(e.error);
                    if (e.error === "first") {
                        cx.set(s, 2);
                    } else {
                        throw e;
                    }
                });
                const v = cx.val(s);
                if (v === 1) throw "first";
                if (v === 2) throw "second";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(seen).toEqual(["first", "second"]);
        expect(err.error).toBe("second");
        expect(err.inner).toBe(null);
    });

    /** c.panic() with no value: a PANIC whose error is undefined; c.panic() of a PANIC keeps it (README c.panic()). */
    test("c.panic() with no value in an effect: the handler sees a PANIC whose error is undefined", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e));
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.panic();
            });
        });
        c.set(s, 1);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe(void 0);
        expect(seen[0].inner).toBe(null);
    });

    /** c.panic() given a PANIC Defect throws that very Defect: identity kept (README "keeps its identity"). */
    test("c.panic() of a compute's PANIC: the handler gets that very Defect", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            if (cx.val(s) === 1) cx.panic("p");
            return 0;
        });
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e));
            r.effect((cx) => {
                const err = cx.rejected(comp);
                if (err !== null) cx.panic(err);
            });
        });
        c.set(s, 1);
        expect(seen[0]).toBe(comp.get());
    });

    /** A finalizer's c.panic() fails the successful run with a PANIC (README c.finalize()). */
    test("a finalizer that calls c.panic() in a successful run: the own handler sees a PANIC, the effect survives", () => {
        const s = signal(0);
        const seen = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                cx.recover((e) => seen.push(e.type + ":" + e.error));
                if (cx.val(s) === 1) {
                    cx.finalize(() => cx.panic("fp"));
                }
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(seen).toEqual([PANIC + ":fp"]);
        expect(eff.is(DISPOSED)).toBe(false);
    });

    /** A compute's c.panic() in a cleanup fails its re-run with that PANIC (README c.cleanup(): "A compute has no handlers: its re-run fails with the error before its fn is called"). */
    test("a compute cleanup that throws: the compute's value is a PANIC holding it, the fn is not called", () => {
        const s = signal(0);
        const log = [];
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            log.push(v);
            cx.cleanup(() => {
                if (v === 0) throw "cl";
            });
            return v;
        });
        comp.get();
        c.set(s, 1);
        const v = comp.get();
        expect(v.type).toBe(PANIC);
        expect(v.error).toBe("cl");
        expect(log).toEqual([0]);
        c.set(s, 2);
        expect(comp.get()).toBe(2);
    });

    /** onReject gets the task's very Defect (README "Every waiter gets the same value, through await and onReject alike"). */
    test("onReject of a callback await on a task rejected at idle gets the task's very Defect", () => {
        let rej;
        let task;
        root((r) => {
            task = r.task((cx) => {
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        const seen = [];
        root((r) => {
            r.spawn((cx) => {
                cx.suspend(task, (v) => v, (e) => {
                    seen.push(e);
                });
            });
        });
        rej("t");
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(task.get());
        expect(seen[0].inner).toBe(null);
    });

    /** onReject that throws a raw value fails the run with a PANIC holding it; unhandled, reject() at idle throws it. */
    test("onReject that throws a raw value, unhandled: whoever rejected the task gets a PANIC holding it", () => {
        let rej;
        let task;
        root((r) => {
            task = r.task((cx) => {
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        root((r) => {
            r.spawn((cx) => {
                cx.suspend(task, (v) => v, () => {
                    throw "onrej";
                });
            });
        });
        const err = thrown(() => rej("t"));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("onrej");
    });
});

describe("creation errors at idle", () => {
    /** The creation error is given once, then the root's teardown error (README "What the caller gets"). */
    test("a root fn whose child effect fails at creation, uncaught, and whose cleanup throws: run error main, cleanup behind, once each", () => {
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => {
                    throw "rc";
                });
                r.effect(() => {
                    throw "x";
                });
            })
        );
        expect(errorsOf(err)).toEqual(["x", "rc"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** An effect on the global c that fails at creation with a cleanup that throws: the creator gets both. */
    test("an effect on the global c failing at creation with a throwing cleanup: the creator gets run error then cleanup's", () => {
        const err = thrown(() =>
            c.effect((cx) => {
                cx.cleanup(() => {
                    throw "c";
                });
                throw "x";
            })
        );
        expect(errorsOf(err)).toEqual(["x", "c"]);
    });

    /** A compute created at idle whose fn ends a tree: the creation throws the FATAL, with the tree's teardown error behind it (README "Fatal errors": "the creation of the node"). */
    test("a compute created at idle whose fn ends a kept root's tree: the creation throws FATAL, then the root's cleanup error", () => {
        let kept;
        root((r) => {
            kept = r;
            r.cleanup(() => {
                throw "rc";
            });
        });
        const err = thrown(() => c.compute(() => kept.fatal("F")));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["F", "rc"]);
    });
});

describe("disposal errors and the waiters it rejects", () => {
    /** README "Stale activation safety": waiters are rejected "once the disposal has finished", so the teardown's error comes first, the waiter's after. */
    test("dispose() of a root whose cleanup throws and whose task a waiter elsewhere awaits, unhandled: cleanup error main, the waiter's PANIC behind", () => {
        let task;
        const r = root((r) => {
            r.cleanup(() => {
                throw "rc";
            });
            task = r.task((cx) => {
                cx.suspend(() => {});
            });
        });
        root((r2) => {
            r2.spawn((cx) => {
                cx.suspend(task, (v) => v);
            });
        });
        const err = thrown(() => r.dispose());
        expect(err.error).toBe("rc");
        expect(err.inner.length).toBe(1);
        expect(err.inner[0].type).toBe(PANIC);
        expect(err.inner[0].error.message).toBe("Awaited task was disposed");
    });

    /** On dispose, a cleanup error goes to the node's own handlers first (README c.cleanup()). */
    test("dispose() of a root whose effect's cleanup throws, the effect's own handler takes it: dispose() returns, the root is not asked", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((e) => seen.push("root:" + e.error));
            r.effect((cx) => {
                cx.recover((e) => seen.push("own:" + e.error));
                cx.cleanup(() => {
                    throw "c";
                });
            });
        });
        expect(thrown(() => r.dispose())).toBe(null);
        expect(seen).toEqual(["own:c"]);
    });

    /** The own handler declines: the owner's handler is asked next, with the very same Defect. */
    test("the effect's own handler declines its dispose-time cleanup error: the root's handler takes the same Defect", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((e) => seen.push(e));
            r.effect((cx) => {
                cx.recover((e) => {
                    seen.push(e);
                    throw e;
                });
                cx.cleanup(() => {
                    throw "c";
                });
            });
        });
        expect(thrown(() => r.dispose())).toBe(null);
        expect(seen.length).toBe(2);
        expect(seen[1]).toBe(seen[0]);
    });

    test("an updater that writes itself forever in a batch: the batch throws a PANIC holding the stack overflow, the engine is healthy", () => {
        /** Changed 2026-11-23 (snapshot): an updater runs at the call, so the runaway is a recursion in the writer's code, not queued writes: no Cycle Error. */
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
            });
        });
        const step = (v) => {
            c.set(s, step);
            return v + 1;
        };
        const err = thrown(() =>
            batch(() => {
                c.set(s, step);
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error instanceof RangeError).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

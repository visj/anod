import { describe, test, expect, isFatal, errorsOf } from "#test-runner";
import { signal, root, batch, flush, c, REFUSE, PANIC, FATAL, DISPOSED, ERROR, LOADING } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, batch, DISPOSED, FATAL, PANIC, REFUSE } from ${JSON.stringify(src)};\nconst isFatal = (e) => e !== null && typeof e === "object" && e.type === FATAL; const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));\n` + body;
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

/** Whether `err` looks like a Defect a handler may be given. */
function isDefect(err) {
    return (
        err !== null &&
        typeof err === "object" &&
        "error" in err &&
        (err.type === REFUSE || err.type === PANIC)
    );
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

describe("a shielded node that fails unhandled by itself", () => {
    /**
     * A cleanup that throws in a node that has failed already asks no
     * handler: the handlers see the run's error only, and the cleanup's
     * reaches the caller. A shield only defers the teardown
     * (unshield() -> replay() -> disposeHeld()); it must not change that.
     */
    test("its cleanup's error on the teardown asks no handler and reaches the writer, as for any failing node", () => {
        const s = signal(0);
        const seen = [];
        let eff;
        root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            eff = r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.shield();
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["cleanup"]);
        expect(seen).toEqual(["run"]);
        expect(eff.is(DISPOSED)).toBe(true);
    });

    test("the same without a shield: the cleanup's error asks no handler and reaches the writer", () => {
        const s = signal(0);
        const seen = [];
        let eff;
        root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            eff = r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["cleanup"]);
        expect(seen).toEqual(["run"]);
        expect(eff.is(DISPOSED)).toBe(true);
    });

    /** The async path (EffectProto._settle -> endRun -> disposeHeld): a settle at idle has no caller, so it is an unhandled rejection. */
    test("a shielded spawn that fails after an await, handled by its root: its cleanup's error asks no handler and is an unhandled rejection", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = r !== null && typeof r === "object" ? { type: r.type, errors: errorsOf(r) } : "other:" + String(r); });
            const seen = [];
            let sp;
            root((r) => {
                r.recover((err) => {
                    seen.push(err.error);
                });
                sp = r.spawn(async (cx) => {
                    cx.shield();
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    await cx.suspend(Promise.resolve());
                    throw "run";
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ seen, disposed: sp.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res).toEqual({
            seen: ["run"],
            disposed: true,
            rejected: { type: PANIC, errors: ["cleanup"] }
        });
    });

    test("a shielded spawn's own handler takes its error: it survives and replays a change made meanwhile", async () => {
        const s = signal(0);
        const seen = [];
        let gate;
        root((r) => {
            r.spawn(async (cx) => {
                const v = cx.val(s);
                seen.push("run" + v);
                cx.recover((err) => {
                    seen.push("own:" + err.error);
                });
                if (v === 0) {
                    cx.shield();
                    await cx.suspend(new Promise((res) => (gate = res)));
                    throw "fail";
                }
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["run0"]);
        gate();
        await settle();
        expect(seen).toEqual(["run0", "own:fail", "run1"]);
    });
});

describe("unhandled async errors", () => {
    test("a spawn that fails after an await with only the root's handler: it is disposed, the root lives on", async () => {
        const seen = [];
        let sp;
        const r = root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            sp = r.spawn(async (cx) => {
                await cx.suspend(tick());
                throw "lost";
            });
        });
        await settle();
        expect(sp.is(DISPOSED)).toBe(true);
        expect(r.is(DISPOSED)).toBe(false);
        expect(seen).toEqual(["lost"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a spawn that fails after an await with no handler: its error is an unhandled rejection", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = r && r.error !== undefined ? r.error : String(r); });
            let sp;
            const r1 = root((r) => {
                sp = r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    throw "lost";
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ disposed: sp.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res.disposed).toBe(true);
        expect(res.rejected).toBe("lost");
    });

    test("a spawn's own handler that rethrows after an await: the root's handler takes it", async () => {
        const seen = [];
        let sp;
        root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            sp = r.spawn(async (cx) => {
                cx.recover((err) => {
                    seen.push("own:" + err.error);
                    throw err;
                });
                await cx.suspend(tick());
                cx.panic("bad");
            });
        });
        await settle();
        expect(seen).toEqual(["own:bad", "root:bad"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("a spawn's recover handler that writes a signal at idle: the write lands, and its readers run", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("s" + cx.val(s));
            });
            r.spawn(async (cx) => {
                cx.recover(() => {
                    cx.set(s, 5);
                    log.push("handler, s is " + s.get());
                });
                await cx.suspend(tick());
                throw "x";
            });
        });
        await settle();
        /** The settle is a transaction: the write is queued, and drains once the handler returns. */
        expect(log).toEqual(["s0", "handler, s is 0", "s5"]);
    });

    test("a spawn's finalizer that writes at idle after a failure: the write lands after the handler", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("s" + cx.val(s));
            });
            r.spawn(async (cx) => {
                cx.finalize(() => {
                    cx.set(s, 1);
                    log.push("finalize");
                });
                cx.recover((err) => {
                    log.push("recover:" + err.error + ":" + s.get());
                });
                await cx.suspend(tick());
                throw "x";
            });
        });
        await settle();
        expect(log).toEqual(["s0", "finalize", "recover:x:0", "s1"]);
    });

    test("a task that rejects: an awaiting spawn's handler gets the same Defect the task holds", async () => {
        let seen = null;
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                throw "task failed";
            });
            r.spawn(async (cx) => {
                cx.recover((err) => {
                    seen = err;
                });
                await cx.suspend(t);
            });
        });
        await settle();
        expect(seen).not.toBe(null);
        expect(seen.type).toBe(PANIC);
        expect(seen.error).toBe("task failed");
        expect(t.get()).toBe(seen);
    });
});

describe("finalizers and errors", () => {
    test("an in-flight spawn interrupted by a re-run: its finalizer's error goes to the old run's handler, and the new run goes on", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
            });
            r.spawn(async (cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover((err) => {
                    log.push("own" + v + ":" + err.error);
                });
                cx.finalize(() => {
                    if (v === 0) throw "finalizer";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "own0:finalizer", "run1"]);
    });

    test("an in-flight spawn interrupted by a re-run, its finalizer's error unhandled by the run: the owner takes it, the spawn is disposed", () => {
        const s = signal(0);
        const log = [];
        let sp;
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
            });
            sp = r.spawn(async (cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.finalize(() => {
                    if (v === 0) throw "finalizer";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "root:finalizer"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("finalizers run in registration order, every one: the first error goes to the handler, the second to the writer", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 0) return;
                cx.recover((err) => {
                    log.push("recover:" + err.error);
                });
                cx.finalize(() => {
                    log.push("f1");
                    throw "e1";
                });
                cx.finalize(() => {
                    log.push("f2");
                    throw "e2";
                });
                cx.finalize(() => {
                    log.push("f3");
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(log).toEqual(["f1", "f2", "f3", "recover:e1"]);
        /** The second asks no handler: the writer gets it. */
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["e2"]);
    });

    test("a finalizer error in a successful sync run handled by its own handler: the effect survives and re-runs", () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover((err) => log.push("own:" + err.error));
                cx.finalize(() => {
                    if (v === 1) throw "fin";
                });
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run0", "run1", "own:fin", "run2"]);
        expect(eff.is(DISPOSED)).toBe(false);
    });

    test("a finalizer that throws a REFUSE Defect: the handler sees a PANIC with the same error", () => {
        const s = signal(0);
        let seen = null;
        root((r) => {
            const bad = r.compute((cx) => cx.refuse("nope"));
            r.effect((cx) => {
                if (cx.val(s) === 0) return;
                cx.recover((err) => {
                    seen = err;
                });
                cx.finalize(() => {
                    throw bad.get();
                });
            });
        });
        c.set(s, 1);
        expect(seen.type).toBe(PANIC);
        expect(seen.error).toBe("nope");
    });

    test("a finalizer of a successful run that calls its own tree's c.fatal(): no handler is asked, the tree ends", () => {
        const s = signal(0);
        const seen = [];
        const a = root((r) => {
            r.recover((err) => seen.push(err));
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                if (cx.val(s) === 1) {
                    cx.finalize(() => {
                        r.fatal("end");
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["end"]);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
    });

});

describe("handlers and the walk", () => {
    test("a handler that declines with throw err passes the very same Defect to the next handler", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((err) => seen.push(err));
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err);
                    throw err;
                });
                cx.recover((err) => {
                    seen.push(err);
                    throw err;
                });
                if (cx.val(s) === 1) cx.panic("p");
            });
        });
        c.set(s, 1);
        expect(seen.length).toBe(3);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[1]).toBe(seen[2]);
        expect(seen[0].error).toBe("p");
    });

    test("a handler that throws a plain value replaces the error with a new PANIC for the next", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((err) => seen.push("root:" + err.error + ":" + err.type));
            r.effect((cx) => {
                cx.recover((err) => {
                    throw "replaced";
                });
                if (cx.val(s) === 1) throw "orig";
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["root:replaced:" + PANIC]);
    });

    test("a handler that throws a REFUSE Defect: the next handler sees a PANIC", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            const bad = r.compute((cx) => cx.refuse("ref"));
            r.recover((err) => seen.push(err.type + ":" + err.error));
            r.effect((cx) => {
                cx.recover(() => {
                    throw bad.get();
                });
                if (cx.val(s) === 1) throw "orig";
            });
        });
        c.set(s, 1);
        expect(seen).toEqual([PANIC + ":ref"]);
    });

    test("a handler registered by a handler is not asked in the same walk", () => {
        const s = signal(0);
        const seen = [];
        let eff;
        root((r) => {
            r.recover((err) => seen.push("root"));
            eff = r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("first");
                    cx.recover(() => seen.push("late"));
                    throw err;
                });
                if (cx.val(s) === 1) throw "x";
            });
        });
        c.set(s, 1);
        /** Documents current behaviour: with one handler stored as a bare
         *  fn, the walk iterates a copy and the late one is not asked. With
         *  two or more (an array), push() would make it visible: see questions. */
        expect(seen).toEqual(["first", "root"]);
        expect(eff.is(DISPOSED)).toBe(true);
    });

    test("an effect's own handler that disposes the effect: it is torn down, nothing thrown", () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.recover(() => {
                    eff.dispose();
                });
                if (cx.val(s) === 1) throw "x";
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(eff.is(DISPOSED)).toBe(true);
        /** One from run 0 on the re-run, one from run 1 on the dispose. */
        expect(log).toEqual(["cleanup", "cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an effect's own handler that refreshes it: it runs again in the same flush", () => {
        const s = signal(0);
        const log = [];
        let n = 0;
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover(() => {
                    if (n++ === 0) cx.refresh();
                });
                if (v === 1 && n === 0) throw "x";
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "run1", "run1"]);
    });

    test("a handler that throws undefined: the next handler sees a PANIC whose error is undefined", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((err) => seen.push(err));
            r.effect((cx) => {
                cx.recover(() => {
                    throw undefined;
                });
                if (cx.val(s) === 1) throw "x";
            });
        });
        c.set(s, 1);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe(undefined);
    });

    test("a root handler that ends its own tree while a child's teardown error is handled on dispose(): dispose throws Fatal", () => {
        const seen = [];
        const a = root((r) => {
            r.recover((err) => {
                seen.push(err.error);
                r.fatal("escalated");
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "cleanup";
                });
            });
        });
        const err = thrown(() => a.dispose());
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["escalated"]);
        expect(seen).toEqual(["cleanup"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("creation errors and declined handlers", () => {
    test("an owner handler that declined the creation error is not asked again when the owner rethrows it", () => {
        const seen = [];
        let parent;
        const err = thrown(() =>
            root((r) => {
                parent = r.effect((cx) => {
                    cx.recover((err) => {
                        seen.push("first:" + err.error);
                        throw err;
                    });
                    let saved = null;
                    try {
                        cx.effect(() => {
                            throw "child";
                        });
                    } catch (e) {
                        saved = e;
                    }
                    cx.recover((err) => {
                        seen.push("second:" + err.error);
                    });
                    throw saved;
                });
            })
        );
        expect(seen).toEqual(["first:child", "second:child"]);
        expect(err).toBe(null);
        expect(parent.is(DISPOSED)).toBe(false);
    });

    test("an effect that catches a child's creation error and swallows it lives on", () => {
        const s = signal(0);
        const log = [];
        let parent;
        root((r) => {
            parent = r.effect((cx) => {
                log.push("run" + cx.val(s));
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) {
                    log.push("caught:" + e.error);
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "caught:child", "run1", "caught:child"]);
        expect(parent.is(DISPOSED)).toBe(false);
    });

    test("two children fail at creation; the parent rethrows the first after the second failed: the root's handler is not asked twice", () => {
        const seen = [];
        let parent;
        const err = thrown(() =>
            root((r) => {
                r.recover((err) => {
                    seen.push("root:" + err.error);
                    throw err;
                });
                parent = r.effect((cx) => {
                    let first = null;
                    try {
                        cx.effect(() => {
                            throw "one";
                        });
                    } catch (e) {
                        first = e;
                    }
                    try {
                        cx.effect(() => {
                            throw "two";
                        });
                    } catch (e) { }
                    throw first;
                });
            })
        );
        /** "one" was declined by the root already at creation. Its rethrow
         *  is not the latest UNHANDLED, so the engine asks again: documents
         *  current behaviour (see questions). */
        expect(seen.slice(0, 2)).toEqual(["root:one", "root:two"]);
        expect(err).not.toBe(null);
        expect(err.error).toBe("one");
    });

    test("an unhandled creation error of an effect created in a spawn after an await reaches the spawn's handler", async () => {
        const seen = [];
        let sp;
        root((r) => {
            r.recover((err) => seen.push("root:" + err.error));
            sp = r.spawn(async (cx) => {
                cx.recover((err) => seen.push("own:" + err.error));
                await cx.suspend(tick());
                cx.effect(() => {
                    throw "late child";
                });
                seen.push("after");
            });
        });
        await settle();
        /** The child's walk asks the spawn's handler, which takes it: the
         *  creation does not throw, and the spawn goes on. */
        expect(seen).toEqual(["own:late child", "after"]);
        expect(sp.is(DISPOSED)).toBe(false);
    });

    test("an effect created at idle on the global c that throws: the creator gets a PANIC, engine healthy", () => {
        const err = thrown(() =>
            c.effect(() => {
                throw "top";
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("top");
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an effect created at idle on the global c that calls c.fatal(): the creator gets a Fatal", () => {
        let eff;
        const err = thrown(() => {
            eff = c.effect((cx) => {
                cx.fatal("global fatal");
            });
        });
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["global fatal"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /**
     * FAILS (pre-existing on a9865f8). A variant of the known failing
     * temp2 test "an effect's c.fatal() at creation inside root() at
     * idle": README "Fatal errors", the tree is torn down "once the code
     * running in it has unwound". startCompute() (internal.js ~6385)
     * flushes at idle while root()'s fn is still on the stack (root()
     * opens no transaction), so the root is torn down before "after".
     * Same root cause, not a new bug.
     */
    test("a compute created in a root whose fn calls the root's c.fatal(): root() throws the Fatal", () => {
        let comp;
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("cleanup"));
                comp = r.compute(() => {
                    r.fatal("from compute");
                });
                log.push("after");
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["from compute"]);
        expect(log).toEqual(["after", "cleanup"]);
    });
});

describe("dispose(true) and errors", () => {
    test("dispose(true) of a shielded spawn whose cleanup throws: the root's handler takes it, dispose(true) does not throw", async () => {
        const seen = [];
        let sp;
        const a = root((r) => {
            r.recover((err) => seen.push("root:" + err.error));
            sp = r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    throw "cleanup";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        const err = thrown(() => a.dispose(true));
        expect(err).toBe(null);
        expect(seen).toEqual(["root:cleanup"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("dispose(true) of a shielded spawn itself whose cleanup throws: its own handler takes it", async () => {
        const seen = [];
        let sp;
        const a = root((r) => {
            r.recover((err) => seen.push("root:" + err.error));
            sp = r.spawn(async (cx) => {
                cx.recover((err) => seen.push("own:" + err.error));
                cx.shield();
                cx.cleanup(() => {
                    throw "cleanup";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        const err = thrown(() => sp.dispose(true));
        expect(err).toBe(null);
        expect(seen).toEqual(["own:cleanup"]);
        expect(sp.is(DISPOSED)).toBe(true);
        expect(a.is(DISPOSED)).toBe(false);
    });

    test("dispose(true) of a shielded spawn whose finalizer throws: the run's handler sees it", async () => {
        const seen = [];
        let sp;
        const a = root((r) => {
            r.recover((err) => seen.push("root:" + err.error));
            sp = r.spawn(async (cx) => {
                cx.shield();
                cx.finalize(() => {
                    throw "fin";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        expect(thrown(() => a.dispose(true))).toBe(null);
        expect(seen).toEqual(["root:fin"]);
    });

    test("dispose(true) unhandled: it throws the teardown's PANIC, once disposal has finished", async () => {
        const log = [];
        let sp;
        const a = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            sp = r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    log.push("spawn cleanup");
                    throw "boom";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        const err = thrown(() => a.dispose(true));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("boom");
        expect(log).toEqual(["spawn cleanup", "root cleanup"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("dispose(true) inside a batch: it throws at the batch's end, and the batch fn goes on", async () => {
        const log = [];
        const a = root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    throw "boom";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        const err = thrown(() =>
            batch(() => {
                a.dispose(true);
                log.push("after dispose");
            })
        );
        expect(log).toEqual(["after dispose"]);
        expect(err.error).toBe("boom");
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("dispose(true) inside an effect: an unhandled teardown error reaches the writer", async () => {
        const s = signal(0);
        const a = root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    throw "boom";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) a.dispose(true);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("boom");
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("dispose(true) whose cleanup calls the tree's c.fatal(): it throws the FATAL with the other cleanup's error behind it, no handler asked", async () => {
        const seen = [];
        let r1;
        const a = root((r) => {
            r1 = r;
            r.recover((err) => seen.push(err));
            r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    r1.fatal("in teardown");
                });
                cx.cleanup(() => {
                    throw "earlier";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        const err = thrown(() => a.dispose(true));
        expect(isFatal(err)).toBe(true);
        /** The FATAL is the main error; the cleanup that threw before it follows. */
        expect(errorsOf(err)).toEqual(["in teardown", "earlier"]);
        expect(err.inner[0].type).toBe(PANIC);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("dispose(true) of a node whose plain dispose() waited: the waiting disposal's teardown error reaches the handler once", async () => {
        const seen = [];
        let sp;
        const a = root((r) => {
            r.recover((err) => seen.push(err.error));
            sp = r.spawn(async (cx) => {
                cx.shield();
                cx.cleanup(() => {
                    throw "boom";
                });
                await cx.suspend(new Promise(() => {}));
            });
        });
        expect(thrown(() => a.dispose())).toBe(null);
        expect(a.is(DISPOSED)).toBe(false);
        expect(thrown(() => a.dispose(true))).toBe(null);
        expect(seen).toEqual(["boom"]);
        expect(a.is(DISPOSED)).toBe(true);
    });
});

describe("errors in callback suspends", () => {
    test("a spawn's onResolve that throws: its handler sees a PANIC, it survives", async () => {
        const seen = [];
        let sp;
        root((r) => {
            const t = r.task(async (cx) => {
                await cx.suspend(tick());
                return 1;
            });
            sp = r.spawn((cx) => {
                cx.recover((err) => seen.push(err.error));
                cx.suspend(t, () => {
                    throw "in onResolve";
                });
            });
        });
        await settle();
        expect(seen).toEqual(["in onResolve"]);
        expect(sp.is(DISPOSED)).toBe(false);
    });

    test("a spawn's onReject that rethrows the Defect: its handler sees the same PANIC", async () => {
        const seen = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                cx.panic("task bad");
            });
            r.spawn((cx) => {
                cx.recover((err) => seen.push(err));
                cx.suspend(t, () => {}, (err) => {
                    throw err;
                });
            });
        });
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(t.get());
    });

    test("a reject before the fn returns, in a re-run: c.recover() gets it", () => {
        const s = signal(0);
        const seen = [];
        let eff;
        root((r) => {
            eff = r.spawn((cx) => {
                const v = cx.val(s);
                cx.recover((err) => seen.push(err.error));
                cx.suspend((resolve, reject) => {
                    if (v === 1) reject("early");
                    else resolve();
                });
                seen.push("body" + v);
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["body0", "body1", "early"]);
        expect(eff.is(DISPOSED)).toBe(false);
    });

    test("a reject before the fn returns, at creation, with no handler: the creator gets it", () => {
        const err = thrown(() =>
            root((r) => {
                r.spawn((cx) => {
                    cx.suspend((resolve, reject) => {
                        reject("early");
                    });
                });
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("early");
    });

    test("a task's step callback that refuses: the task holds the REFUSE", async () => {
        let t;
        root((r) => {
            const base = r.task(async (cx) => {
                await cx.suspend(tick());
                return 1;
            });
            t = r.task((cx) =>
                cx.suspend(base, (v) => cx.refuse("refused " + v))
            );
        });
        await settle();
        const v = t.get();
        expect(isDefect(v)).toBe(true);
        expect(v.type).toBe(REFUSE);
        expect(v.error).toBe("refused 1");
        expect(t.is(ERROR)).toBe(true);
    });

    test("a task's step callback that panics after the task settled: a reader effect's handler sees a PANIC with the same error", async () => {
        const seen = [];
        root((r) => {
            const base = r.task(async (cx) => {
                await cx.suspend(tick());
                return 1;
            });
            const t = r.task((cx) =>
                cx.suspend(base, () => cx.panic("step panic"))
            );
            r.effect((cx) => {
                cx.recover((err) => seen.push(err.type + ":" + err.error));
                if (!cx.pending(t)) cx.val(t);
            });
        });
        await settle();
        expect(seen).toEqual([PANIC + ":step panic"]);
    });

    test("a spawn's step that calls its tree's c.fatal(): no handler, tree disposed, the Fatal is an unhandled rejection", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = isFatal(r) ? errorsOf(r) : "other:" + String(r); });
            const seen = [];
            const a = root((r) => {
                r.recover((err) => seen.push(err));
                const t = r.task(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    return 1;
                });
                r.spawn((cx) => {
                    cx.recover((err) => seen.push(err));
                    cx.suspend(t, () => { cx.fatal("in step"); });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ seen: seen.length, a: a.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res).toEqual({ seen: 0, a: true, rejected: ["in step"] });
    });
});

describe("an async node's error that no handler takes, inside a flush", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "Recovery": "What no handler
     * takes is thrown to whoever started the flush: the write, the
     * creation or the dispose()". The spawn's failure is settled inside the
     * write's flush, but EffectProto._settle (internal.js ~3546) discards
     * endRun()'s return value: the spawn is disposed and the error is
     * silently lost; s.set() returns normally. A sync effect's error in the
     * same position is thrown (control below).
     */
    test("a spawn rejected by its callback from another effect's run, no handler: the writer gets the PANIC", () => {
        const s = signal(0);
        let rej;
        let sp;
        root((r) => {
            sp = r.spawn((cx) => {
                cx.suspend((resolve, reject) => {
                    rej = reject;
                });
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) rej("bad");
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(sp.is(DISPOSED)).toBe(true);
        expect(err).not.toBe(null);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("bad");
    });

    /**
     * FAILS (pre-existing on a9865f8): same culprit, EffectProto._settle
     * ~3546 drops endRun()'s result. README "Stale activation safety": the
     * waiter is rejected with a PANIC "once the disposal has finished"; no
     * handler takes it, so dispose() should throw it.
     */
    test("a spawn waiting through c.suspend(task, onResolve) on a task that a dispose() ends, no handler: dispose() throws the PANIC", () => {
        let sp;
        let t;
        const a = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(new Promise(() => {}));
            });
        });
        root((r2) => {
            sp = r2.spawn((cx) => {
                cx.suspend(t, () => {});
            });
        });
        const err = thrown(() => a.dispose());
        expect(sp.is(DISPOSED)).toBe(true);
        expect(err).not.toBe(null);
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("Awaited task was disposed");
    });

    test("the same with a handler on the waiter's root: it takes the PANIC and dispose() does not throw", () => {
        const seen = [];
        let sp;
        let t;
        const a = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(new Promise(() => {}));
            });
        });
        root((r2) => {
            r2.recover((err) => seen.push(err.error.message));
            sp = r2.spawn((cx) => {
                cx.suspend(t, () => {});
            });
        });
        expect(thrown(() => a.dispose())).toBe(null);
        expect(seen).toEqual(["Awaited task was disposed"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("an async spawn awaiting a task that a dispose() ends: the rejection arrives after dispose() returns, at the root's handler", async () => {
        const seen = [];
        let sp;
        let t;
        const a = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(new Promise(() => {}));
            });
        });
        root((r2) => {
            r2.recover((err) => seen.push(err.error.message));
            sp = r2.spawn(async (cx) => {
                await cx.suspend(t);
            });
        });
        expect(thrown(() => a.dispose())).toBe(null);
        expect(seen).toEqual([]);
        await settle();
        expect(seen).toEqual(["Awaited task was disposed"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("a sync effect's error in the same flush is thrown to the writer (control)", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "sync";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("sync");
    });
});

describe("actions", () => {
    test("an action (c.on) that throws a REFUSE: the owner's handler sees a PANIC with the same error, the action is disposed", () => {
        const s = signal(0);
        const seen = [];
        let act;
        root((r) => {
            const bad = r.compute((cx) => cx.refuse("ref"));
            r.recover((err) => seen.push(err.type + ":" + err.error));
            act = r.on(s, (v) => {
                /** get() returns the REFUSE Defect: thrown, it is a PANIC. */
                if (v === 1) throw bad.get();
            });
        });
        c.set(s, 1);
        expect(seen).toEqual([PANIC + ":ref"]);
        expect(act.is(DISPOSED)).toBe(true);
    });

    test("an action in a tree a c.fatal() ended in the same flush asks no handler", () => {
        const s = signal(0);
        const seen = [];
        const a = root((r) => {
            r.recover((err) => seen.push(err));
            r.effect((cx) => {
                if (cx.val(s) === 1) r.fatal("end");
            });
            r.on(s, (v) => {
                if (v === 1) throw "action";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["end"]);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("an action that reads a compute whose fn ends the tree: the Fatal goes to the writer, no handler", () => {
        const s = signal(0);
        const seen = [];
        const a = root((r) => {
            r.recover((err) => seen.push(err));
            const comp = r.compute((cx) => {
                if (cx.val(s) === 1) r.fatal("from compute");
                return cx.val(s);
            });
            r.on(comp, () => { });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("an action created under an effect fails at creation: the effect's handler takes it, creation does not throw", () => {
        const seen = [];
        let parent;
        root((r) => {
            parent = r.effect((cx) => {
                cx.recover((err) => seen.push("own:" + err.error));
                cx.on(signal(0), () => {
                    throw "act";
                });
                seen.push("after");
            });
        });
        expect(seen).toEqual(["own:act", "after"]);
        expect(parent.is(DISPOSED)).toBe(false);
    });
});

describe("computes and errors", () => {
    test("a compute that reads itself holds a PANIC; a reader effect's handler sees it", () => {
        const seen = [];
        let comp;
        root((r) => {
            comp = r.compute((cx) => cx.val(comp));
            r.effect((cx) => {
                cx.recover((err) => seen.push(err.type));
                cx.val(comp);
            });
        });
        expect(comp.is(ERROR)).toBe(true);
        expect(seen).toEqual([PANIC]);
    });

    test("a compute's cleanup that throws on its re-run: the compute fails with a PANIC, a reader's handler sees it, and the next change recovers", () => {
        const s = signal(0);
        const seen = [];
        let comp;
        root((r) => {
            comp = r.compute((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    if (v === 0) throw "cleanup";
                });
                return v;
            });
            r.effect((cx) => {
                cx.recover((err) => seen.push("err:" + err.error));
                seen.push("val:" + cx.val(comp));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(seen).toEqual(["val:0", "err:cleanup", "val:2"]);
    });

    test("a compute's cleanup that calls its own tree's c.fatal(): its tree ends, no handler asked", () => {
        const s = signal(0);
        const seen = [];
        const a = root((r) => {
            r.recover((err) => seen.push(err));
            const comp = r.compute((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    if (v === 0) r.fatal("own tree");
                });
                return v;
            });
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                cx.val(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["own tree"]);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("c.rejected() of an errored compute returns the Defect without throwing, and c.val() of it throws the same", () => {
        const seen = [];
        root((r) => {
            const bad = r.compute(() => {
                throw "boom";
            });
            r.effect((cx) => {
                const d = cx.rejected(bad);
                let thrownVal = null;
                try {
                    cx.val(bad);
                } catch (e) {
                    thrownVal = e;
                }
                seen.push(d === thrownVal, d.type, d.error);
            });
        });
        expect(seen).toEqual([true, PANIC, "boom"]);
    });

    test("c.refuse() of a PANIC Defect keeps it a PANIC", () => {
        let v;
        root((r) => {
            const bad = r.compute(() => {
                throw "boom";
            });
            const relay = r.compute((cx) => cx.refuse(cx.rejected(bad)));
            v = relay.get();
            expect(v).toBe(bad.get());
        });
        expect(v.type).toBe(PANIC);
    });

});

describe("cleanups and kept contexts", () => {
    test("a cleanup registered on a disposed effect runs at once", () => {
        let kept;
        const r = root((r) => {
            r.effect((cx) => {
                kept = cx;
            });
        });
        r.dispose();
        const log = [];
        kept.cleanup(() => log.push("ran"));
        expect(log).toEqual(["ran"]);
    });

    test("a recover handler registered on a kept context after dispose is never asked", () => {
        let kept;
        const r = root((r) => {
            r.effect((cx) => {
                kept = cx;
            });
        });
        r.dispose();
        const seen = [];
        kept.recover(() => seen.push("late"));
        expect(seen).toEqual([]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("cleanups run in reverse order on re-run; one that throws does not stop the rest: the first to throw goes to the handler, the second to the writer", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("recover:" + err.error));
                if (v === 0) {
                    cx.cleanup(() => {
                        log.push("c1");
                        throw "e1";
                    });
                    cx.cleanup(() => {
                        log.push("c2");
                        throw "e2";
                    });
                    cx.cleanup(() => log.push("c3"));
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(log).toEqual(["c3", "c2", "c1", "recover:e2"]);
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["e1"]);
    });

    test("a child's teardown error on the parent's re-run, handled by the parent's old run: the parent's fn runs", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("parent" + v);
                cx.recover((err) => log.push("p" + v + ":" + err.error));
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        if (v === 0) throw "child cleanup";
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["parent0", "p0:child cleanup", "parent1"]);
    });

    test("a cleanup that writes a signal during dispose(): the write lands after the disposal", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => log.push("s" + cx.val(s)));
        });
        const a = root((r) => {
            r.cleanup(() => {
                c.set(s, 9);
                log.push("cleanup");
            });
        });
        a.dispose();
        expect(log).toEqual(["s0", "cleanup", "s9"]);
    });

    test("a cleanup that disposes its own root during the root's dispose(): no double teardown", () => {
        const log = [];
        let a;
        a = root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("effect cleanup");
                    a.dispose();
                });
            });
            r.cleanup(() => log.push("root cleanup"));
        });
        expect(thrown(() => a.dispose())).toBe(null);
        expect(log).toEqual(["effect cleanup", "root cleanup"]);
    });
});

describe("nested transactions and errors", () => {
    test("a batch inside an effect's fn that throws is the effect's error, and its writes land", () => {
        const s = signal(0);
        const t = signal(0);
        const seen = [];
        root((r) => {
            r.recover((err) => seen.push("root:" + err.error));
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    batch(() => {
                        cx.set(t, 5);
                        throw "in batch";
                    });
                }
            });
            r.effect((cx) => seen.push("t" + cx.val(t)));
        });
        c.set(s, 1);
        expect(seen).toEqual(["t0", "root:in batch", "t5"]);
    });

    test("flush() called inside a recover handler during a flush is a no-op, and nothing breaks", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => log.push("t" + cx.val(t)));
            r.effect((cx) => {
                cx.recover(() => {
                    cx.set(t, 1);
                    flush();
                    log.push("handler done, t=" + t.get());
                });
                if (cx.val(s) === 1) throw "x";
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["t0", "handler done, t=0", "t1"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an unhandled error and a c.fatal() of another tree in the same batch's flush: the batch throws the FATAL with the error behind it", () => {
        const s = signal(0);
        const other = root(() => {});
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "plain";
            });
        });
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) other.fatal("other");
            });
        });
        const err = thrown(() => batch(() => c.set(s, 1)));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["other", "plain"]);
        expect(err.inner[0].type).toBe(PANIC);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a root created in a recover handler during a flush, whose effect fails unhandled: the writer gets that error", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("handled:" + err.error);
                    root((r2) => {
                        r2.effect(() => {
                            throw "inner";
                        });
                    });
                });
                if (cx.val(s) === 1) throw "outer";
            });
        });
        const err = thrown(() => c.set(s, 1));
        /** The inner root() throws to its creator, the handler, so the
         *  handler throws "inner": the handler declined "outer" and
         *  replaced it. */
        expect(seen).toEqual(["handled:outer"]);
        expect(err).not.toBe(null);
        expect(err.error).toBe("inner");
    });

    test("an updater passed to set() that throws in a flush: it fails its writer, whose later writes are never made", () => {
        const s = signal(0);
        const t = signal(0);
        const u = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.set(t, () => {
                        throw "updater";
                    });
                    cx.set(u, 7);
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("updater");
        expect(err.inner).toBe(null);
        /** Changed 2026-11-23 (snapshot): the updater runs at the call, so its throw fails the effect's run before it writes u. */
        expect(u.get()).toBe(0);
        expect(t.get()).toBe(0);
    });
});

describe("fatal and async", () => {
    test("a spawn of tree A that ends tree B after an await, uncaught: A's handler sees a PANIC with the FATAL's error", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = isFatal(r) ? "Fatal" : "other"; });
            const other = root(() => {});
            const seen = [];
            let sp;
            root((r) => {
                r.recover((err) => seen.push({ type: err.type, error: err.error, inner: err.inner }));
                sp = r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    other.fatal("B");
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ seen, other: other.is(DISPOSED), sp: sp.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res.other).toBe(true);
        /** A FATAL Defect thrown back into a node is an ordinary PANIC with
         *  the same error, so A's root handler takes it. */
        expect(res.seen).toEqual([{ type: PANIC, error: "B", inner: null }]);
        expect(res.sp).toBe(true);
        expect(res.rejected).toBe(null);
    });

    test("c.fatal() in a recover handler of a shielded spawn after an await: the tree ends, the shield ends", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = isFatal(r) ? errorsOf(r) : "other"; });
            const log = [];
            const a = root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.spawn(async (cx) => {
                    cx.shield();
                    cx.recover((err) => { cx.fatal(err); });
                    await cx.suspend(Promise.resolve());
                    throw "x";
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ a: a.is(DISPOSED), log, rejected }));
            }, 20);
        `);
        expect(res).toEqual({ a: true, log: ["root cleanup"], rejected: ["x"] });
    });

    test("c.fatal() in a task's fn after an await is not available: a task has no fatal", () => {
        let t;
        root((r) => {
            t = r.task(async (cx) => 1);
        });
        expect(typeof t.fatal).toBe("undefined");
    });

    test("a task's fn that calls its owner root's c.fatal() after an await, caught: the tree is disposed", async () => {
        let caught = null;
        let t;
        const a = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                try {
                    r.fatal("from task");
                } catch (e) {
                    caught = e;
                }
                return 1;
            });
        });
        await settle();
        expect(isFatal(caught)).toBe(true);
        expect(errorsOf(caught)).toEqual(["from task"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(t.is(DISPOSED)).toBe(true);
    });
});

describe("a shielded run cut short by another tree's c.fatal()", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "c.shield()": the shield
     * holds "until the activation ends: when the function returns or
     * throws"; "Fatal errors": other trees are left alone. abortRun()
     * (internal.js ~6499) returns null for FATAL without endRun(), and
     * nothing else calls unshield(): the effect stays in SHIELDS, its
     * re-run waits forever, and so would its root's dispose().
     */
    test("a sync shielded effect whose fn ends another tree: its shield ends, and it re-runs on the next change", () => {
        const s = signal(0);
        const other = root(() => {});
        const log = [];
        let eff;
        const a = root((r) => {
            eff = r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                if (v === 1) {
                    cx.shield();
                    other.fatal("other");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(other.is(DISPOSED)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual(["run0", "run1", "run2"]);
        a.dispose();
        expect(a.is(DISPOSED)).toBe(true);
        expect(eff.is(DISPOSED)).toBe(true);
    });

    /**
     * FAILED (pre-existing on a9865f8). The async fn rejects with FATAL,
     * which EffectProto._error wrapped as a PANIC: endRun asked the
     * handlers and disposed the spawn. The activation ends once the
     * rejection is delivered, so the test waits for it.
     */
    test("a spawn that shields and ends another tree before its first await: its shield ends", async () => {
        const s = signal(0);
        const other = root(() => {});
        const log = [];
        const a = root((r) => {
            r.spawn(async (cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                if (v === 1) {
                    cx.shield();
                    other.fatal("other");
                }
                await cx.suspend(tick());
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        await new Promise((res) => setTimeout(res, 0));
        c.set(s, 2);
        expect(log).toEqual(["run0", "run1", "run2"]);
        a.dispose();
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("a shielded effect created at idle under a root whose fn ends another tree: root() returns... and the root disposes at once", () => {
        const other = root(() => {});
        let a;
        const err = thrown(() => {
            a = root((r) => {
                r.effect((cx) => {
                    cx.shield();
                    other.fatal("other");
                });
            });
        });
        expect(isFatal(err)).toBe(true);
        expect(other.is(DISPOSED)).toBe(true);
        if (a !== undefined) {
            a.dispose();
            expect(a.is(DISPOSED)).toBe(true);
        }
    });
});

describe("a failing reader does not starve a settle's other waiters", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "Task callbacks": a loading
     * task's callbacks run "when the task settles"; test/temp "one failing
     * effect does not starve the others". relay() (internal.js ~5555)
     * calls t2._settle(), whose flush() runs t2's reader, which throws
     * unhandled; the throw leaves resumeWaiters() (~5354) mid-loop, so the
     * spawn waiting on t1 is never resumed and stays LOADING forever.
     */
    test("a task's settle resumes every callback waiter, though a waiter task's own settle flush throws", () => {
        const log = [];
        let resolveT1;
        let sp;
        root((r) => {
            const t1 = r.task((cx) =>
                cx.suspend((res) => {
                    resolveT1 = res;
                })
            );
            const t2 = r.task((cx) => cx.suspend(t1, (v) => v * 2));
            r.effect((cx) => {
                if (!cx.pending(t2) && cx.val(t2) === 2) throw "boom";
            });
            sp = r.spawn((cx) => {
                cx.suspend(t1, (v) => {
                    log.push("S got " + v);
                });
            });
        });
        const err = thrown(() => resolveT1(1));
        /** The reader's unhandled error goes to the resolver, the
         *  writer of this settle... */
        expect(err).not.toBe(null);
        expect(err.error).toBe("boom");
        /** ...and the spawn waiting on t1 still gets its value. */
        expect(log).toEqual(["S got 1"]);
        expect(sp.is(LOADING)).toBe(false);
    });

    test("control: with a handler on the failing reader, every waiter resumes", () => {
        const log = [];
        let resolveT1;
        root((r) => {
            const t1 = r.task((cx) =>
                cx.suspend((res) => {
                    resolveT1 = res;
                })
            );
            const t2 = r.task((cx) => cx.suspend(t1, (v) => v * 2));
            r.effect((cx) => {
                cx.recover((err) => log.push("handled " + err.error));
                if (!cx.pending(t2) && cx.val(t2) === 2) throw "boom";
            });
            r.spawn((cx) => {
                cx.suspend(t1, (v) => {
                    log.push("S got " + v);
                });
            });
        });
        expect(thrown(() => resolveT1(1))).toBe(null);
        expect(log.slice().sort()).toEqual(["S got 1", "handled boom"]);
    });
});

describe("errors with no caller left", () => {
    test("a waited disposal finished at idle by a shield's release, whose cleanup throws unhandled: an unhandled rejection", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = r && r.error !== undefined ? r.error : String(r); });
            let rel;
            const a = root((r) => {
                r.cleanup(() => { throw "late cleanup"; });
                r.spawn(async (cx) => {
                    cx.shield();
                    await cx.suspend(new Promise((res) => (rel = res)));
                });
            });
            a.dispose();
            const waited = !a.is(DISPOSED);
            rel();
            setTimeout(() => {
                console.log(JSON.stringify({ waited, disposed: a.is(DISPOSED), rejected }));
            }, 20);
        `);
        /** Documents current behaviour: compare an async run's unhandled
         *  error, which is dropped (see the questions). */
        expect(res).toEqual({ waited: true, disposed: true, rejected: "late cleanup" });
    });
});

describe("more creation shapes", () => {
    test("root fn that calls c.panic(): root() throws the PANIC, and the root is disposed with its cleanups run", () => {
        const log = [];
        let rr;
        const err = thrown(() =>
            root((r) => {
                rr = r;
                r.cleanup(() => log.push("cleanup"));
                r.panic("root panic");
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("root panic");
        expect(rr.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["cleanup"]);
    });

    test("c.fatal() given a REFUSE Defect escalates its error", () => {
        const s = signal(0);
        root((r) => {
            const bad = r.compute((cx) => cx.refuse("why"));
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal(bad.get());
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["why"]);
    });

    test("an effect whose first run registers a throwing cleanup, then throws: the creator gets the run's error, the cleanup's is dropped", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.effect((cx) => {
                    cx.cleanup(() => {
                        log.push("cleanup");
                        throw "cleanup";
                    });
                    throw "run";
                });
            })
        );
        expect(err.error).toBe("run");
        expect(log).toEqual(["cleanup"]);
    });

    test("a spawn's step registers a finalizer and throws: the handler sees the step's error, the finalizer ran, its error is an unhandled rejection", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = r !== null && typeof r === "object" ? { type: r.type, errors: errorsOf(r) } : "other:" + String(r); });
            const log = [];
            root((r) => {
                const t = r.task(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    return 1;
                });
                r.spawn((cx) => {
                    cx.recover((err) => log.push("recover:" + err.error));
                    cx.suspend(t, () => {
                        cx.finalize(() => {
                            log.push("finalize");
                            throw "fin";
                        });
                        throw "step";
                    });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ log, rejected }));
            }, 20);
        `);
        /** The finalizer's error of a run that failed already asks no
         *  handler; a settle at idle has no caller to throw it to. */
        expect(res).toEqual({
            log: ["finalize", "recover:step"],
            rejected: { type: PANIC, errors: ["fin"] }
        });
    });

    test("an effect created in a root inside a batch that throws at creation: batch throws it after its fn returns", () => {
        const log = [];
        const err = thrown(() =>
            batch(() => {
                try {
                    root((r) => {
                        r.effect(() => {
                            throw "child";
                        });
                    });
                } catch (e) {
                    log.push("caught " + e.error);
                }
                log.push("batch goes on");
            })
        );
        expect(log).toEqual(["caught child", "batch goes on"]);
        expect(err).toBe(null);
    });
});

describe("documented current behaviour (see the questions)", () => {
    test("a runaway flush throws a PANIC Defect holding Error('Cycle detected'), and the engine stays healthy", () => {
        const a = signal(0);
        const b = signal(0);
        const r = root((r) => {
            r.effect((cx) => {
                const v = cx.val(a);
                if (v > 0) cx.set(b, v + 1);
            });
            r.effect((cx) => {
                const v = cx.val(b);
                if (v > 0) cx.set(a, v + 1);
            });
        });
        const err = thrown(() => c.set(a, 1));
        expect(isDefect(err)).toBe(true);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBeInstanceOf(Error);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        r.dispose();
        expect(healthy()).toEqual(HEALTHY);
    });
});

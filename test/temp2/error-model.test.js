import { describe, test, expect } from "#test-runner";
import { signal, root, batch, flush, c, REFUSE, PANIC, Fatal, DISPOSED, ERROR, EAGER } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, DISPOSED, Fatal, PANIC, REFUSE } from ${JSON.stringify(src)};\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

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
    s.set(2);
    batch(() => {
        s.set(3);
        s.set(4);
    });
    r.dispose();
    s.set(5);
    return log;
}
const HEALTHY = ["a2", "b1", "a4", "b2", "a8", "b4"];

describe("c.fatal() of another tree from a teardown", () => {
    /**
     * FAILS (regression from 85bce91). README ~564 "a handler only ever
     * sees PANIC"; ~1080 "Other trees are left alone". callAll() returns
     * the FATAL sentinel for a cleanup that calls another tree's
     * c.fatal(); clearRun() (internal.js ~4244) sees isKilled(owner) false
     * and hands FATAL to checkRecover(), so A's handlers get `{}`.
     */
    test("a cleanup of tree A that ends tree B on A's re-run: A's handlers never see a non-Defect", () => {
        const s = signal(0);
        const seen = [];
        const b = root((r) => {
            r.effect((cx) => {
                cx.val(s);
            });
        });
        const a = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err);
                });
                if (cx.val(s) === 0) {
                    cx.cleanup(() => {
                        b.fatal("B ends");
                    });
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["B ends"]);
        expect(b.is(DISPOSED)).toBe(true);
        for (const e of seen) {
            expect(isDefect(e)).toBe(true);
        }
        expect(healthy()).toEqual(HEALTHY);
    });

    /** FAILS (regression from 85bce91): same root cause, dispose path. */
    test("a cleanup of tree A that ends tree B on A's dispose(): no handler sees a non-Defect", () => {
        const seen = [];
        const b = root(() => {});
        const a = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    b.fatal("B ends");
                });
            });
        });
        const err = thrown(() => a.dispose());
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["B ends"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(true);
        for (const e of seen) {
            expect(isDefect(e)).toBe(true);
        }
        expect(healthy()).toEqual(HEALTHY);
    });

    /**
     * README ~564; engine rule "FATAL is never a value". A c.fatal() only
     * cuts its callback short (callAll): a compute has no owner link, so
     * its cleanup's c.fatal() is no error of the compute, which re-runs.
     * Its own tree's c.fatal() disposes it with the tree, as a.dispose()
     * would: a reader in another tree is not failed by it, and never sees
     * the sentinel.
     */
    test("a compute's cleanup that calls its tree's c.fatal(): readers in another tree never see the sentinel", () => {
        const s = signal(0);
        const seen = [];
        const vals = [];
        let comp;
        let ended = false;
        const a = root((r) => {
            comp = r.compute((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    if (s.get() === 1 && !ended) {
                        ended = true;
                        r.fatal("A ends");
                    }
                });
                return v;
            });
        });
        const b = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                vals.push(cx.val(comp));
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["A ends"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(comp.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(false);
        for (const e of seen) {
            expect(isDefect(e)).toBe(true);
        }
        expect(vals).toEqual([0, 1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** Same rule: an unowned compute whose cleanup ends a tree re-runs normally. */
    test("an unowned compute's cleanup that ends a tree re-runs normally", () => {
        const s = signal(0);
        const a = root(() => {});
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            cx.cleanup(() => {
                if (s.get() === 1) {
                    a.fatal("A ends");
                }
            });
            return v;
        });
        s.set(1);
        const err = thrown(() => comp.get());
        expect(err).toBeInstanceOf(Fatal);
        expect(comp.get()).toBe(1);
        expect(comp.is(ERROR)).toBe(false);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("fatal across trees", () => {
    test("an effect of tree A that ends tree B: A is left alone and keeps reacting", () => {
        const s = signal(0);
        const log = [];
        const b = root((r) => {
            r.effect((cx) => {
                log.push("b" + cx.val(s));
            });
        });
        const a = root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("a" + v);
                if (v === 1) {
                    b.fatal("B ends");
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["B ends"]);
        expect(b.is(DISPOSED)).toBe(true);
        expect(a.is(DISPOSED)).toBe(false);
        s.set(2);
        expect(log.slice(-1)).toEqual(["a2"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("two trees ended in one flush: both in the Fatal, both disposed, a third tree alive", () => {
        const s = signal(0);
        const log = [];
        const t1 = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("one");
            });
        });
        const t2 = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("two");
            });
        });
        const t3 = root((r) => {
            r.effect((cx) => {
                log.push(cx.val(s));
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors.slice().sort()).toEqual(["one", "two"]);
        expect(t1.is(DISPOSED)).toBe(true);
        expect(t2.is(DISPOSED)).toBe(true);
        expect(t3.is(DISPOSED)).toBe(false);
        s.set(2);
        expect(log).toEqual([0, 1, 2]);
        /** The next flush's Fatal holds only its own errors. */
        const t4 = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 3) cx.fatal("four");
            });
        });
        const err2 = thrown(() => s.set(3));
        expect(err2.errors).toEqual(["four"]);
        expect(t4.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a tree ended in one flush does not count as ended in the next: its handlers of a new tree are asked", () => {
        const s = signal(0);
        const seen = [];
        const a = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("A");
            });
        });
        expect(thrown(() => s.set(1))).toBeInstanceOf(Fatal);
        root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.effect((cx) => {
                if (cx.val(s) === 2) throw "later";
            });
        });
        expect(thrown(() => s.set(2))).toBe(null);
        expect(seen).toEqual(["later"]);
    });

    test("c.fatal() on a disposed effect's kept context at idle throws a Fatal and leaves the engine healthy", () => {
        let kept;
        const r = root((r) => {
            r.effect((cx) => {
                kept = cx;
            });
        });
        r.dispose();
        const err = thrown(() => kept.fatal("late"));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["late"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("c.fatal() in a spawn after an await can be caught there as a Fatal, and the tree is disposed", async () => {
        let caught = null;
        let after = 0;
        const r = root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(tick());
                try {
                    cx.fatal("async");
                } catch (e) {
                    caught = e;
                }
                after++;
            });
        });
        await settle();
        expect(caught).toBeInstanceOf(Fatal);
        expect(caught.errors).toEqual(["async"]);
        expect(r.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("rethrowing a creation error", () => {
    /**
     * FAILS (pre-existing). README ~1033: a node's own handler that
     * returns has handled its error, and the node survives. endRun()
     * (internal.js ~6481) sees error === UNHANDLED with the child in
     * _owned and skips every handler, including one registered after the
     * child's walk, so the parent is disposed and root() throws.
     */
    test("an effect that catches a child's creation error, then registers a handler and rethrows: the handler is asked", () => {
        const seen = [];
        let parent;
        const err = thrown(() =>
            root((r) => {
                parent = r.effect((cx) => {
                    let saved = null;
                    try {
                        cx.effect(() => {
                            throw "child";
                        });
                    } catch (e) {
                        saved = e;
                    }
                    seen.push("caught:" + saved.error);
                    cx.recover((err) => {
                        seen.push("parent:" + err.error);
                    });
                    throw saved;
                });
            })
        );
        /** The parent's own handler, registered after the child declined
         *  it, takes the rethrow: the parent survives and root() returns. */
        expect(seen).toEqual(["caught:child", "parent:child"]);
        expect(err).toBe(null);
        expect(parent.is(DISPOSED)).toBe(false);
    });

    test("an effect that catches a child's creation error and then fails with a different error: its handler sees the new one", () => {
        const seen = [];
        root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("parent:" + err.error);
                });
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) { }
                throw "own";
            });
        });
        expect(seen).toEqual(["parent:child", "parent:own"]);
    });
});

describe("finalizers and other trees", () => {
    /**
     * README "c.finalize()": "A finalizer that throws ... never replaces
     * the run's own error". A finalizer of a failed async run that ends
     * another tree must not drop the run's error, which still reaches the
     * spawn's own handler.
     */
    test("an async run fails, its finalizer ends another tree: the run's error still reaches its handler", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => {
                rejected = r instanceof Fatal ? r.errors : "other";
            });
            const seen = [];
            const other = root(() => {});
            const r1 = root((r) => {
                r.spawn(async (cx) => {
                    cx.recover((err) => { seen.push(err.error); });
                    cx.finalize(() => {
                        try { other.fatal("other ends"); } catch (e) {}
                    });
                    await cx.suspend(Promise.resolve());
                    throw "run failed";
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ seen, other: other.is(DISPOSED), r1: r1.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res.other).toBe(true);
        expect(res.rejected).toEqual(["other ends"]);
        expect(res.seen).toEqual(["run failed"]);
        expect(res.r1).toBe(false);
    });

    /** As above, with a shielded spawn: the shield must release, so the
     *  spawn runs again on the next change. */
    test("a shielded spawn whose finalizer ends another tree: its shield still releases", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => {
                rejected = r instanceof Fatal ? r.errors : "other";
            });
            const log = [];
            const s = signal(0);
            const other = root(() => {});
            const r1 = root((r) => {
                r.spawn(async (cx) => {
                    cx.shield();
                    const v = cx.val(s);
                    log.push("run" + v);
                    cx.finalize(() => {
                        if (v === 0) { try { other.fatal("other ends"); } catch (e) {} }
                    });
                    await cx.suspend(Promise.resolve());
                    log.push("done" + v);
                });
            });
            setTimeout(() => {
                try { s.set(1); } catch (e) { log.push("threw"); }
                setTimeout(() => {
                    console.log(JSON.stringify({ log, other: other.is(DISPOSED), rejected }));
                }, 20);
            }, 20);
        `);
        expect(res.other).toBe(true);
        expect(res.log).toEqual(["run0", "done0", "run1", "done1"]);
    });
    /**
     * FAILS (regression from 032a214). README ~625: a finalizer "never
     * replaces the run's own error". EffectProto._settle (internal.js
     * ~3516) returns early on a FATAL from clearFinalize() without checking
     * isKilled(this), so a FATAL of another tree drops the run's error:
     * no handler, no endRun.
     */
    test("an async run fails, its finalizer ends another tree, uncaught: the run's error still reaches its handler", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => {
                rejected = r instanceof Fatal ? r.errors : "other";
            });
            const seen = [];
            const other = root(() => {});
            const r1 = root((r) => {
                r.spawn(async (cx) => {
                    cx.recover((err) => { seen.push(err.error); });
                    cx.finalize(() => {
                        other.fatal("other ends");
                    });
                    await cx.suspend(Promise.resolve());
                    throw "run failed";
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ seen, other: other.is(DISPOSED), r1: r1.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res.other).toBe(true);
        expect(res.rejected).toEqual(["other ends"]);
        expect(res.seen).toEqual(["run failed"]);
        expect(res.r1).toBe(false);
    });

    /**
     * FAILS (pre-existing; since 032a214 by the same early return in
     * EffectProto._settle ~3516). README ~1369: the shield ends with the
     * activation. The return skips unshield(), so the spawn stays locked
     * and never runs again.
     */
    test("a shielded spawn whose finalizer ends another tree, uncaught: its shield still releases", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => {
                rejected = r instanceof Fatal ? r.errors : "other";
            });
            const log = [];
            const s = signal(0);
            const other = root(() => {});
            const r1 = root((r) => {
                r.spawn(async (cx) => {
                    cx.shield();
                    const v = cx.val(s);
                    log.push("run" + v);
                    cx.finalize(() => {
                        if (v === 0) { other.fatal("other ends"); }
                    });
                    await cx.suspend(Promise.resolve());
                    log.push("done" + v);
                });
            });
            setTimeout(() => {
                try { s.set(1); } catch (e) { log.push("threw"); }
                setTimeout(() => {
                    console.log(JSON.stringify({ log, other: other.is(DISPOSED), rejected }));
                }, 20);
            }, 20);
        `);
        expect(res.other).toBe(true);
        expect(res.log).toEqual(["run0", "done0", "run1", "done1"]);
    });
});

describe("REFUSE reaching effects and spawns", () => {
    test("a spawn awaiting a refused task: its handler sees a PANIC with the same error", async () => {
        const seen = [];
        const s = signal(0);
        root((r) => {
            const t = r.task(async (cx) => {
                const v = cx.val(s);
                await cx.suspend(tick());
                return v === 1 ? cx.refuse("bad") : v;
            });
            r.spawn(async (cx) => {
                cx.recover((err) => {
                    seen.push(err.type + ":" + err.error);
                });
                await cx.suspend(t);
            });
        });
        await settle();
        s.set(1);
        await settle();
        await settle();
        expect(seen).toEqual([PANIC + ":bad"]);
    });

    test("onReject of c.suspend(task, ...) gets the refused Defect as it is", async () => {
        const seen = [];
        let refused;
        root((r) => {
            const t = r.task(async (cx) => {
                await cx.suspend(tick());
                refused = cx.refuse("no");
                return refused;
            });
            r.spawn((cx) => {
                cx.suspend(
                    t,
                    () => { },
                    (err) => {
                        seen.push(err);
                    }
                );
            });
        });
        await settle();
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(refused);
        expect(seen[0].type).toBe(REFUSE);
    });

    test("an action reading a refused compute: the owner's handler sees a PANIC, the action is disposed", () => {
        const s = signal(0);
        const seen = [];
        let act;
        root((r) => {
            r.recover((err) => {
                seen.push(err.type + ":" + err.error);
            });
            const comp = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : 0));
            act = r.action((cx) => {
                cx.val(comp);
            });
        });
        s.set(1);
        expect(seen).toEqual([PANIC + ":r"]);
        expect(act.is(DISPOSED)).toBe(true);
    });

    test("an effect's c.panic() of a refused Defect from c.rejected(): handler sees PANIC, same error", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            const comp = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : 0));
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err.type + ":" + err.error);
                });
                const e = cx.rejected(comp);
                if (e) cx.panic(e);
            });
        });
        s.set(1);
        expect(seen).toEqual([PANIC + ":r"]);
    });
});

describe("Defect identity and c.rejected", () => {
    test("a failed task reloading keeps the same Defect in c.rejected(), then null after it succeeds", async () => {
        const s = signal(0);
        const log = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                const v = cx.val(s);
                await cx.suspend(tick());
                if (v === 1) throw "fail";
                return v;
            });
            r.effect((cx) => {
                log.push(cx.rejected(t));
            });
        });
        await settle();
        s.set(1);
        await settle();
        const last = log[log.length - 1];
        expect(isDefect(last)).toBe(true);
        expect(last.error).toBe("fail");
        s.set(2);
        /** While it loads again, the same Defect. */
        const during = log[log.length - 1];
        expect(during).toBe(last);
        await settle();
        expect(log[log.length - 1]).toBe(null);
    });

    test("a Defect rethrown by a user try/catch in a compute passes on with the same identity", () => {
        const s = signal(0);
        const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("x") : 0));
        const b = c.compute((cx) => {
            try {
                return cx.val(a);
            } catch (e) {
                throw e;
            }
        });
        s.set(1);
        expect(b.get()).toBe(a.get());
        expect(b.get().type).toBe(REFUSE);
    });

    test("c.rejected() on a disposed sender throws (it is a read)", () => {
        const s = signal(0);
        const a = c.compute((cx) => cx.val(s));
        a.dispose();
        const b = c.compute((cx) => cx.rejected(a));
        expect(isDefect(b.get())).toBe(true);
        expect(b.get().type).toBe(PANIC);
    });

    test("a handler's c.panic(err) given the same PANIC passes it on unchanged", () => {
        const seen = [];
        let first;
        root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    first = err;
                    cx.panic(err);
                });
                throw "x";
            });
        });
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(first);
    });
});

describe("errored computes recover", () => {
    test("a panicked compute recovers on the next change, and its reader effect sees the value", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const comp = r.compute((cx) => {
                const v = cx.val(s);
                if (v === 1) throw "bad";
                return v;
            });
            r.effect((cx) => {
                cx.recover(() => {
                    log.push("handled");
                });
                log.push(cx.val(comp));
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual([0, "handled", 2]);
    });

    test("a compute whose cleanup threw recovers on the next change", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            cx.cleanup(() => {
                if (v === 0) throw "cleanup";
            });
            return v;
        });
        s.set(1);
        expect(comp.get().type).toBe(PANIC);
        expect(comp.get().error).toBe("cleanup");
        s.set(2);
        expect(comp.get()).toBe(2);
    });

    test("an effect handling its own error on first run stays subscribed and re-runs", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    log.push("h:" + err.error);
                });
                const v = cx.val(s);
                log.push(v);
                if (v === 0) throw "first";
            });
        });
        s.set(1);
        expect(log).toEqual([0, "h:first", 1]);
    });
});

describe("errors in batch() and nested flushes", () => {
    test("a batch that disposes a root whose cleanup throws unhandled: the batch throws the PANIC, all is torn down", () => {
        const log = [];
        const r = root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("c1");
                    throw "cleanup";
                });
            });
            r.cleanup(() => {
                log.push("rc");
            });
        });
        const err = thrown(() =>
            batch(() => {
                r.dispose();
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("cleanup");
        expect(log).toEqual(["c1", "rc"]);
        expect(r.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("nested batch: an inner batch fn's throw passes through the outer batch, writes before it commit", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        c.effect((cx) => {
            log.push(cx.val(s) + ":" + cx.val(t));
        });
        const err = thrown(() =>
            batch(() => {
                s.set(1);
                batch(() => {
                    t.set(1);
                    throw "inner";
                });
            })
        );
        expect(err).toBe("inner");
        expect(log).toEqual(["0:0", "1:1"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an effect that writes inside its fn while another effect of the flush fails: the writer gets the error, the write lands", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        c.effect((cx) => {
            if (cx.val(s) === 1) throw "bad";
        });
        c.effect((cx) => {
            if (cx.val(s) === 1) t.set(10);
        });
        c.effect((cx) => {
            log.push(cx.val(t));
        });
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("bad");
        expect(log).toEqual([0, 10]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a flush with many unhandled errors: all failing effects disposed, all healthy siblings run", () => {
        const s = signal(0);
        const log = [];
        const nodes = [];
        for (let i = 0; i < 6; i++) {
            nodes.push(
                c.effect((cx) => {
                    const v = cx.val(s);
                    if (i % 2 === 0 && v === 1) throw "e" + i;
                    log.push(i + ":" + v);
                })
            );
        }
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("e0");
        expect(log.filter((x) => x.endsWith(":1")).sort()).toEqual(["1:1", "3:1", "5:1"]);
        for (let i = 0; i < 6; i++) {
            expect(nodes[i].is(DISPOSED)).toBe(i % 2 === 0);
        }
        s.set(2);
        expect(log.filter((x) => x.endsWith(":2")).sort()).toEqual(["1:2", "3:2", "5:2"]);
    });
});

describe("actions' errors", () => {
    test("an action on the global c that throws: the writer gets it, the action is disposed, the engine works", () => {
        const s = signal(0);
        const log = [];
        const a = c.action((cx) => {
            const v = cx.val(s);
            log.push(v);
            if (v === 1) cx.panic("act");
        });
        const err = thrown(() => s.set(1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("act");
        expect(a.is(DISPOSED)).toBe(true);
        s.set(2);
        expect(log).toEqual([0, 1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an action under an effect whose handler takes the error: the effect survives, the action is disposed", () => {
        const s = signal(0);
        const log = [];
        let act;
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    log.push("h:" + err.error);
                });
                cx.val(s);
                log.push("run");
                act = cx.action((ax) => {
                    if (ax.val(s) === 1) throw "act";
                });
            });
        });
        const before = act;
        s.set(1);
        expect(log).toContain("h:act");
        /** The effect re-ran on the same change too, or not, but it is alive. */
        s.set(2);
        expect(log[log.length - 1]).toBe("run");
    });

    test("an action that throws in its first run at creation under a root with no handler: root() throws, root disposed", () => {
        let r1;
        const err = thrown(() => {
            root((r) => {
                r1 = r;
                r.action(() => {
                    throw "first";
                });
            });
        });
        expect(err.error).toBe("first");
        expect(r1.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("cleanup and finalize error routing", () => {
    test("a finalizer error is dropped when the run already failed: the handler sees the run's error once", () => {
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err.error);
                });
                cx.finalize(() => {
                    throw "fin";
                });
                throw "run";
            });
        });
        expect(seen).toEqual(["run"]);
    });

    test("a finalizer error of an async run that succeeded reaches the spawn's handler; the spawn survives", async () => {
        const seen = [];
        const s = signal(0);
        const log = [];
        let sp;
        root((r) => {
            sp = r.spawn(async (cx) => {
                cx.recover((err) => {
                    seen.push(err.error);
                });
                const v = cx.val(s);
                cx.finalize(() => {
                    if (v === 0) throw "fin";
                });
                await cx.suspend(tick());
                log.push(v);
            });
        });
        await settle();
        expect(seen).toEqual(["fin"]);
        expect(sp.is(DISPOSED)).toBe(false);
        s.set(1);
        await settle();
        expect(log).toEqual([0, 1]);
    });

    test("cleanup error and child cleanup error on re-run: the parent's run handler sees only the first", () => {
        const s = signal(0);
        const seen = [];
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err.error);
                });
                log.push(cx.val(s));
                cx.effect((ch) => {
                    ch.cleanup(() => {
                        throw "child";
                    });
                });
                cx.cleanup(() => {
                    throw "own";
                });
            });
        });
        s.set(1);
        expect(seen).toEqual(["child"]);
        expect(log).toEqual([0, 1]);
    });

    test("dispose() of an effect whose cleanup throws and whose own handler rethrows: the owner's handler takes it, dispose() does not throw", () => {
        const seen = [];
        let e;
        const r = root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            e = r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("own:" + err.error);
                    throw err;
                });
                cx.cleanup(() => {
                    throw "c";
                });
            });
        });
        expect(thrown(() => e.dispose())).toBe(null);
        expect(seen).toEqual(["own:c", "root:c"]);
        expect(e.is(DISPOSED)).toBe(true);
        expect(r.is(DISPOSED)).toBe(false);
    });

    test("a cleanup error on re-run, unhandled: the writer gets it, the node is disposed, siblings run", () => {
        const s = signal(0);
        const log = [];
        let e;
        e = c.effect((cx) => {
            const v = cx.val(s);
            cx.cleanup(() => {
                if (v === 0) throw "c";
            });
        });
        c.effect((cx) => {
            log.push(cx.val(s));
        });
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("c");
        expect(e.is(DISPOSED)).toBe(true);
        expect(log).toEqual([0, 1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a root's dispose(): children's teardown error goes to the root's own handler; dispose() does not throw", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "child";
                });
            });
        });
        expect(thrown(() => r.dispose())).toBe(null);
        expect(seen).toEqual(["child"]);
    });

    test("a handler that throws during a teardown walk replaces the error for the next handler", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((err) => {
                seen.push("root:" + err.error);
            });
            r.effect((cx) => {
                cx.recover(() => {
                    throw "replaced";
                });
                cx.cleanup(() => {
                    throw "orig";
                });
            });
        });
        r.dispose();
        expect(seen).toEqual(["root:replaced"]);
    });
});

describe("fatal in teardown and handler contexts", () => {
    test("c.fatal() in the root's own handler while handling a child's error during a flush", () => {
        const s = signal(0);
        const log = [];
        const r = root((r) => {
            r.recover(() => {
                r.fatal("escalated");
            });
            r.recover(() => {
                log.push("second");
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                if (cx.val(s) === 1) throw "x";
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["escalated"]);
        /** Once as the re-run tears down the first run, once as the failed run is torn down. */
        expect(log).toEqual(["cleanup", "cleanup"]);
        expect(r.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("c.fatal() in a compute's cleanup on dispose, same tree: no handler asked, dispose throws Fatal", () => {
        const seen = [];
        const r = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.compute((cx) => {
                cx.cleanup(() => {
                    r.fatal("from compute cleanup");
                });
                return 1;
            });
        });
        const err = thrown(() => r.dispose());
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["from compute cleanup"]);
        expect(seen).toEqual([]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("c.fatal() in a cleanup during a re-run, followed by a throwing cleanup: no handler asked", () => {
        const s = signal(0);
        const seen = [];
        const r = root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err);
                });
                cx.val(s);
                cx.cleanup(() => {
                    throw "after";
                });
                cx.cleanup(() => {
                    cx.fatal("cleanup fatal");
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["cleanup fatal"]);
        expect(seen).toEqual([]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() in a task callback continuing a run at idle ends the tree", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => {
                rejected = r instanceof Fatal ? r.errors : "other:" + String(r);
            });
            const log = [];
            const r1 = root((r) => {
                r.cleanup(() => log.push("torn"));
                const t = r.task(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    return 1;
                });
                r.spawn((cx) => {
                    cx.suspend(t, () => {
                        try { cx.fatal("cb"); } catch (e) {}
                        log.push("after");
                    });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ log, disposed: r1.is(DISPOSED), rejected }));
            }, 20);
        `);
        expect(res.disposed).toBe(true);
        expect(res.log).toEqual(["after", "torn"]);
        expect(res.rejected).toEqual(["cb"]);
    });
});

describe("more routing", () => {
    test("a child effect created in a re-run fails, its owner's handler takes it: the owner's fn goes on and the owner survives", () => {
        const s = signal(0);
        const log = [];
        let parent, child;
        root((r) => {
            parent = r.effect((cx) => {
                cx.recover((err) => {
                    log.push("h:" + err.error);
                });
                const v = cx.val(s);
                child = cx.effect(() => {
                    if (v === 1) throw "child";
                });
                log.push("after" + v);
            });
        });
        s.set(1);
        expect(log).toEqual(["after0", "h:child", "after1"]);
        expect(child.is(DISPOSED)).toBe(true);
        expect(parent.is(DISPOSED)).toBe(false);
        s.set(2);
        expect(log[log.length - 1]).toBe("after2");
    });

    test("a root created inside an effect whose fn throws: the inner root is disposed, the effect's handler sees the error", () => {
        const s = signal(0);
        const seen = [];
        let inner;
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err.type + ":" + err.error);
                });
                if (cx.val(s) === 1) {
                    root((ir) => {
                        inner = ir;
                        throw "inner";
                    });
                }
            });
        });
        s.set(1);
        expect(seen).toEqual([PANIC + ":inner"]);
        expect(inner.is(DISPOSED)).toBe(true);
    });

    test("a new effect at idle that writes, then throws, where the write ends another tree: creation throws the Fatal", () => {
        const s = signal(0);
        const t = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("tree");
            });
        });
        const err = thrown(() =>
            c.effect(() => {
                s.set(1);
                throw "creation";
            })
        );
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["tree"]);
        expect(t.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a bound effect on a refused compute without a handler: the writer gets a PANIC with the same error", () => {
        const s = signal(0);
        let eff;
        root((r) => {
            const comp = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : cx.val(s)));
            eff = r.effect(comp, () => { });
        });
        const err = thrown(() => s.set(1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("r");
        expect(eff.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a bound action on a refused compute: the owner's handler sees PANIC", () => {
        const s = signal(0);
        const seen = [];
        let act;
        root((r) => {
            r.recover((err) => {
                seen.push(err.type + ":" + err.error);
            });
            const comp = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : cx.val(s)));
            act = r.action(comp, () => { });
        });
        s.set(1);
        expect(seen).toEqual([PANIC + ":r"]);
        expect(act.is(DISPOSED)).toBe(true);
    });

    test("an EAGER compute that panics: the effect reading it gets the same PANIC in its handler", () => {
        const s = signal(0);
        const seen = [];
        let comp;
        root((r) => {
            comp = r.compute(
                (cx) => {
                    if (cx.val(s) === 1) throw "eager";
                    return cx.val(s);
                },
                void 0,
                EAGER
            );
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err);
                });
                cx.val(comp);
            });
        });
        s.set(1);
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(comp.get());
        expect(seen[0].error).toBe("eager");
    });
});

describe("tasks and errors", () => {
    test("a sync task fn that refuses: get() is a REFUSE Defect, and an effect reading it sees PANIC", () => {
        const seen = [];
        let t;
        root((r) => {
            t = r.task((cx) => cx.refuse("sync refuse"));
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err.type + ":" + err.error);
                });
                cx.val(t);
            });
        });
        expect(t.get().type).toBe(REFUSE);
        expect(t.get().error).toBe("sync refuse");
        expect(seen).toEqual([PANIC + ":sync refuse"]);
    });

    test("a task's c.panic() after an await: an awaiting spawn's handler gets the very same Defect", async () => {
        const seen = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                cx.panic("p");
            });
            r.spawn(async (cx) => {
                cx.recover((err) => {
                    seen.push(err);
                });
                await cx.suspend(t);
            });
        });
        await settle();
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(t.get());
        expect(seen[0].type).toBe(PANIC);
    });

    test("a failed task that reloads and refuses: c.rejected() gives the new REFUSE, then null on success", async () => {
        const s = signal(0);
        const log = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                const v = cx.val(s);
                await cx.suspend(tick());
                if (v === 1) throw "panic";
                if (v === 2) return cx.refuse("refuse");
                return v;
            });
            r.effect((cx) => {
                const e = cx.rejected(t);
                log.push(e === null ? null : e.type + ":" + e.error);
            });
        });
        await settle();
        s.set(1);
        await settle();
        s.set(2);
        await settle();
        s.set(3);
        await settle();
        expect(log.filter((x, i) => i === 0 || x !== log[i - 1])).toEqual([
            null,
            PANIC + ":panic",
            REFUSE + ":refuse",
            null
        ]);
    });
});

describe("dispose(true) and nested settles", () => {
    /**
     * FAILS (pre-existing; reproduced at a9865f8). README ~1083: the Fatal
     * goes to dispose(). settleIdle() (internal.js ~5145) resets
     * NESTED = false instead of restoring it, so inside dispose(true)'s
     * forceDispose a later c.fatal() flushes re-entrantly; the Fatal that
     * flush throws is caught by callAll() and wrapped by failure() as a
     * PANIC, so dispose(true) throws Defect { error: Fatal, type: PANIC }.
     */
    test("dispose(true): a cleanup resolves another node, a later cleanup calls c.fatal(): dispose(true) throws the Fatal", async () => {
        const log = [];
        let resolveB;
        const b = root((r) => {
            r.spawn((cx) => {
                cx.suspend(
                    (res) => {
                        resolveB = res;
                    }
                );
            });
            r.spawn((cx) => { });
        });
        let a;
        a = root((r) => {
            r.cleanup(() => {
                log.push("fatal");
                r.fatal("x");
            });
            r.cleanup(() => {
                log.push("resolve");
                resolveB(1);
            });
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(new Promise(() => { }));
            });
        });
        const err = thrown(() => a.dispose(true));
        expect(log).toEqual(["resolve", "fatal"]);
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["x"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(false);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("fatal timing at creation", () => {
    /**
     * FAILS (pre-existing). startEffect()'s idle branch (internal.js
     * ~6390) flushes right after the new effect's run, while root()'s fn
     * is still on the stack (root() opens no transaction), so the tree is
     * torn down before the fn unwinds. A root fn that catches the Fatal and
     * goes on gets ILLEGAL_READ from its next r.effect().
     */
    test("an effect's c.fatal() at creation inside root() at idle: the root is torn down after its fn has unwound", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("cleanup"));
                try {
                    r.effect((cx) => cx.fatal("x"));
                } finally {
                    log.push("fn unwinds");
                }
            })
        );
        expect(err).toBeInstanceOf(Fatal);
        expect(log).toEqual(["fn unwinds", "cleanup"]);
    });

    test("the same inside a batch: the root fn unwinds first, then the teardown", () => {
        const log = [];
        const err = thrown(() =>
            batch(() => {
                root((r) => {
                    r.cleanup(() => log.push("cleanup"));
                    try {
                        r.effect((cx) => cx.fatal("x"));
                    } finally {
                        log.push("fn unwinds");
                    }
                });
            })
        );
        expect(err).toBeInstanceOf(Fatal);
        expect(log).toEqual(["fn unwinds", "cleanup"]);
    });
});

describe("fatal during a fatal teardown", () => {
    test("a cleanup that calls c.fatal() again while its tree is torn down: both errors are in the Fatal", () => {
        const s = signal(0);
        const r = root((r) => {
            r.cleanup(() => {
                r.fatal("second");
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("first");
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["first", "second"]);
        expect(r.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a cleanup of a tree being ended ends another tree: both are disposed, both errors in the Fatal", () => {
        const s = signal(0);
        const log = [];
        const b = root((r) => {
            r.cleanup(() => log.push("b torn"));
        });
        const a = root((r) => {
            r.cleanup(() => {
                b.fatal("B");
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("A");
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["A", "B"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["b torn"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a finalizer of an in-flight spawn that throws during a fatal teardown is dropped: no handler asked", () => {
        const s = signal(0);
        const seen = [];
        const log = [];
        const r = root((r) => {
            r.recover((err) => seen.push(err));
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err));
                cx.finalize(() => {
                    log.push("fin");
                    throw "fin";
                });
                await cx.suspend(new Promise(() => { }));
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("end");
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["end"]);
        expect(log).toEqual(["fin"]);
        expect(seen).toEqual([]);
        expect(r.is(DISPOSED)).toBe(true);
    });
});

describe("odd thrown values", () => {
    test("an effect that throws undefined: the writer gets a PANIC whose error is undefined, engine healthy", () => {
        const s = signal(0);
        const e = c.effect((cx) => {
            if (cx.val(s) === 1) throw void 0;
        });
        const err = thrown(() => s.set(1));
        expect(isDefect(err)).toBe(true);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(undefined);
        expect(e.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a cleanup that throws null on re-run: the own handler gets a PANIC whose error is null", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                cx.val(s);
                cx.cleanup(() => {
                    throw null;
                });
            });
        });
        s.set(1);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe(null);
    });

    test("a handler that throws null replaces the error with a PANIC whose error is null", () => {
        const seen = [];
        root((r) => {
            r.recover((err) => seen.push(err));
            r.effect((cx) => {
                cx.recover(() => {
                    throw null;
                });
                throw "x";
            });
        });
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe(null);
    });
});

describe("disposals queued by a teardown", () => {
    test("a cleanup that disposes another root whose cleanup throws unhandled: the writer gets it, both torn down", () => {
        const s = signal(0);
        const log = [];
        const b = root((r) => {
            r.cleanup(() => {
                log.push("b");
                throw "b cleanup";
            });
        });
        const a = root((r) => {
            r.effect((cx) => {
                cx.val(s);
                cx.cleanup(() => {
                    log.push("a");
                    b.dispose();
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("b cleanup");
        expect(log).toEqual(["a", "b"]);
        expect(b.is(DISPOSED)).toBe(true);
        expect(a.is(DISPOSED)).toBe(false);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("async recover", () => {
    test("a spawn's own handler takes an error after an await: it survives and runs again on the next change", async () => {
        const s = signal(0);
        const log = [];
        let sp;
        root((r) => {
            sp = r.spawn(async (cx) => {
                cx.recover((err) => log.push("h:" + err.error));
                const v = cx.val(s);
                await cx.suspend(tick());
                if (v === 0) throw "async";
                log.push("ok" + v);
            });
        });
        await settle();
        expect(sp.is(DISPOSED)).toBe(false);
        s.set(1);
        await settle();
        expect(log).toEqual(["h:async", "ok1"]);
    });

    test("a spawn's handler rethrows after an await: the owner's handler takes it, the spawn is disposed, its cleanups run", async () => {
        const log = [];
        let sp;
        const r = root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            sp = r.spawn(async (cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.recover((err) => {
                    log.push("own:" + err.error);
                    throw err;
                });
                await cx.suspend(tick());
                throw "async";
            });
        });
        await settle();
        expect(log).toEqual(["own:async", "root:async", "cleanup"]);
        expect(sp.is(DISPOSED)).toBe(true);
        expect(r.is(DISPOSED)).toBe(false);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a spawn rejected because the task it awaits is disposed: handler sees PANIC 'Awaited task was disposed'", async () => {
        const seen = [];
        let t;
        root((r) => {
            const inner = root((ir) => {
                t = ir.task(async (cx) => {
                    await cx.suspend(new Promise(() => { }));
                });
            });
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err));
                await cx.suspend(t);
            });
            r.cleanup(() => { });
            setTimeout(() => inner.dispose(), 0);
        });
        await new Promise((res) => setTimeout(res, 5));
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error.message).toBe("Awaited task was disposed");
    });
});

describe("more flush shapes", () => {
    test("flush() inside a batch throws an effect's error to the batch fn, which can catch it; the batch goes on", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        c.effect((cx) => {
            if (cx.val(s) === 1) throw "mid";
        });
        c.effect((cx) => {
            log.push(cx.val(t));
        });
        let caught = null;
        const err = thrown(() =>
            batch(() => {
                s.set(1);
                try {
                    flush();
                } catch (e) {
                    caught = e;
                }
                t.set(1);
            })
        );
        expect(caught.error).toBe("mid");
        expect(err).toBe(null);
        expect(log).toEqual([0, 1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("errors in two roots in one flush: each root's handler gets its own, the writer gets nothing", () => {
        const s = signal(0);
        const seen = [];
        for (const name of ["a", "b"]) {
            root((r) => {
                r.recover((err) => seen.push(name + ":" + err.error));
                r.effect((cx) => {
                    if (cx.val(s) === 1) throw name;
                });
            });
        }
        expect(thrown(() => s.set(1))).toBe(null);
        expect(seen).toEqual(["a:a", "b:b"]);
    });

    test("a recover handler registered after an await is asked for a later failure of the same run", async () => {
        const seen = [];
        root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(tick());
                cx.recover((err) => seen.push(err.error));
                await cx.suspend(tick());
                throw "late";
            });
        });
        await settle();
        await settle();
        expect(seen).toEqual(["late"]);
    });

    test("an unhandled error in a scoped effect's child at a re-run reaches the writer once, siblings unharmed", () => {
        const s = signal(0);
        const log = [];
        let parent;
        parent = c.effect((cx) => {
            const v = cx.val(s);
            cx.effect(() => {
                if (v === 1) throw "child";
            });
        });
        c.effect((cx) => {
            log.push(cx.val(s));
        });
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("child");
        expect(parent.is(DISPOSED)).toBe(true);
        expect(log).toEqual([0, 1]);
        expect(healthy()).toEqual(HEALTHY);
    });
});

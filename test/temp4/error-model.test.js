import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, flush, c, REFUSE, PANIC, Fatal, DISPOSED, ERROR, LOADING } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick);
const macrotask = () => new Promise((r) => setTimeout(r, 0));
const never = () => new Promise(() => {});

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

/**
 * A write no anod error could belong to: an unrelated effect on the
 * global c that only reads a fresh signal. Returns what the write
 * threw, which is null unless an earlier error leaked into this flush.
 */
function unrelatedWrite() {
    const x = signal(0);
    const e = c.effect((cx) => {
        cx.val(x);
    });
    const err = thrown(() => x.set(1));
    e.dispose();
    return err;
}

/** A root locked by a shielded spawn that never ends on its own. */
function lockedRoot(onCleanup) {
    return root((r) => {
        r.cleanup(onCleanup);
        r.spawn(async (cx) => {
            cx.shield();
            await cx.suspend(never());
        });
    });
}

describe("an idle entry point whose run ends a disposal unhandled", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "c.cleanup()": on dispose,
     * an unhandled cleanup error is thrown by "dispose() or the write that
     * caused it ... once the disposal has finished"; "Recovery": "What no
     * handler takes is thrown to whoever started the flush: the write, the
     * creation or the dispose()". Here the creation started it. Culprit:
     * startEffect (internal.js ~6452) only flushes when SENDER_COUNT or
     * DISPOSER_COUNT is set. dispose(true) inside the run tears the root
     * down at once (forceDispose -> disposeHeld -> raise), which leaves the
     * error in PENDING with nothing queued, so the creation returns, and
     * the next flush anywhere throws the error to an unrelated writer.
     */
    test("a new effect at idle whose run calls dispose(true): the creation throws the teardown's PANIC", () => {
        const locked = lockedRoot(() => {
            throw "root cleanup";
        });
        const err = thrown(() =>
            c.effect(() => {
                locked.dispose(true);
            })
        );
        expect(locked.is(DISPOSED)).toBe(true);
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("root cleanup");
        expect(unrelatedWrite()).toBe(null);
    });

    /**
     * FAILS (pre-existing on a9865f8). Same as above: the leaked error is
     * thrown to the next, unrelated writer. Culprit: startEffect
     * (internal.js ~6452), which does not flush for a PENDING error.
     */
    test("the error does not leak into the next unrelated flush", () => {
        const locked = lockedRoot(() => {
            throw "root cleanup";
        });
        thrown(() =>
            c.effect(() => {
                locked.dispose(true);
            })
        );
        expect(unrelatedWrite()).toBe(null);
    });

    /**
     * FAILS (pre-existing on a9865f8). The same for a compute pulled at
     * idle. Culprit: ComputeProto.get (internal.js ~2804), which flushes
     * only for queued writes or disposals, not for PENDING.
     */
    test("a stale compute pulled by get() at idle whose fn calls dispose(true): get() throws the PANIC", () => {
        const locked = lockedRoot(() => {
            throw "root cleanup";
        });
        const s = signal(0);
        const comp = c.compute((cx) => {
            if (cx.val(s) === 1) {
                locked.dispose(true);
            }
            return cx.val(s);
        });
        s.set(1);
        const err = thrown(() => comp.get());
        expect(locked.is(DISPOSED)).toBe(true);
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("root cleanup");
        expect(unrelatedWrite()).toBe(null);
    });

    test("control: the same dispose(true) in a batch throws at the batch's end", () => {
        const locked = lockedRoot(() => {
            throw "root cleanup";
        });
        const err = thrown(() =>
            batch(() => {
                locked.dispose(true);
            })
        );
        expect(err.error).toBe("root cleanup");
        expect(unrelatedWrite()).toBe(null);
    });

    test("control: a teardown error the locked root's own handler takes leaves nothing behind", () => {
        const seen = [];
        const locked = root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.cleanup(() => {
                throw "root cleanup";
            });
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(never());
            });
        });
        const err = thrown(() =>
            c.effect(() => {
                locked.dispose(true);
            })
        );
        expect(err).toBe(null);
        expect(seen).toEqual(["root cleanup"]);
        expect(unrelatedWrite()).toBe(null);
    });
});

describe("an async waiter's unhandled error inside a transaction with a caller", () => {
    /**
     * FAILS (pre-existing on a9865f8, where a plain dispose() dropped it
     * too; 491b906 fixed only the flush path). README "Stale activation
     * safety": "When a task is disposed, the nodes waiting on it are
     * rejected once the disposal has finished, with a Defect of type
     * PANIC"; "Recovery": what no handler takes "is thrown to whoever
     * started the flush: ... the dispose()". A plain dispose() throws it.
     * Culprit: EffectProto._settle (internal.js ~3538) only keeps the
     * error when FLUSHING. dispose(true) runs as a transaction:
     * teardown() delivers the rejections itself, outside a flush, so the
     * waiter's error is dropped.
     */
    test("dispose(true) of a locked root whose task a callback waiter waits on: dispose(true) throws the PANIC", async () => {
        let task;
        const owner = root((r) => {
            task = r.task(async (cx) => {
                await cx.suspend(never());
                return 1;
            });
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(never());
            });
        });
        let waiter;
        root((r) => {
            waiter = r.effect((cx) => {
                cx.suspend(task, () => {});
            });
        });
        await settle();
        const err = thrown(() => owner.dispose(true));
        expect(waiter.is(DISPOSED)).toBe(true);
        expect(isDefect(err)).toBe(true);
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("Awaited task was disposed");
    });

    test("control: a plain dispose() of the same shape throws the PANIC", async () => {
        let task;
        const owner = root((r) => {
            task = r.task(async (cx) => {
                await cx.suspend(never());
                return 1;
            });
        });
        let waiter;
        root((r) => {
            waiter = r.effect((cx) => {
                cx.suspend(task, () => {});
            });
        });
        await settle();
        const err = thrown(() => owner.dispose());
        expect(waiter.is(DISPOSED)).toBe(true);
        expect(err.error.message).toBe("Awaited task was disposed");
    });

    /**
     * FAILS (pre-existing on a9865f8). README "Recovery": what no handler
     * takes "is thrown to whoever started the flush: the write". Inside a
     * batch the same write throws it. Culprit: EffectProto._settle
     * (internal.js ~3538): a plain r.set(v) at idle resumes the waiters
     * in a transaction (settleNotify pass 4), not a flush, so the
     * waiter's unhandled error is dropped.
     */
    test("res.set(v) at idle resumes a callback waiter whose onResolve throws: the write throws the PANIC", async () => {
        const res = resource(0, async (cx) => {
            await cx.suspend(never());
            return 1;
        });
        let waiter;
        root((r) => {
            waiter = r.effect((cx) => {
                cx.suspend(res, (v) => {
                    throw "onResolve " + v;
                });
            });
        });
        await settle();
        const err = thrown(() => res.set(5));
        expect(waiter.is(DISPOSED)).toBe(true);
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("onResolve 5");
    });

    test("control: the same write inside a batch throws the PANIC", async () => {
        const res = resource(0, async (cx) => {
            await cx.suspend(never());
            return 1;
        });
        let waiter;
        root((r) => {
            waiter = r.effect((cx) => {
                cx.suspend(res, (v) => {
                    throw "onResolve " + v;
                });
            });
        });
        await settle();
        const err = thrown(() => batch(() => res.set(5)));
        expect(waiter.is(DISPOSED)).toBe(true);
        expect(err.error).toBe("onResolve 5");
    });

    test("control: with a handler on the waiter's root, res.set(v) does not throw and the handler sees it once", async () => {
        const res = resource(0, async (cx) => {
            await cx.suspend(never());
            return 1;
        });
        const seen = [];
        root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.effect((cx) => {
                cx.suspend(res, (v) => {
                    throw "onResolve " + v;
                });
            });
        });
        await settle();
        expect(thrown(() => res.set(5))).toBe(null);
        expect(seen).toEqual(["onResolve 5"]);
    });
});

describe("a handler's c.fatal() during a re-run's teardown", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "Fatal errors": "It ends the
     * tree the moment it's called ... nothing in it runs again." Culprit:
     * clearRun (internal.js ~4268): isKilled() is checked before
     * checkRecover(), and checkRecover() returns null when a handler ends
     * its own tree, so clearRun returns null and EffectProto._update goes
     * on to run the fn of a node in an ended tree.
     */
    test("the effect's fn does not run again after its own handler ended the tree", () => {
        const s = signal(0);
        const log = [];
        const a = root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover((err) => {
                    log.push("handler:" + err.error);
                    cx.fatal("ended by handler");
                });
                cx.cleanup(() => {
                    if (v === 0) {
                        throw "cleanup";
                    }
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["ended by handler"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["run0", "handler:cleanup"]);
    });

    /** FAILS (pre-existing on a9865f8): same culprit, clearRun ~4268. */
    test("the same with the root's c.fatal() in a handler of the re-running effect", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover(() => {
                    r.fatal("root ended");
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        if (v === 0) {
                            throw "child cleanup";
                        }
                    });
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(log).toEqual(["run0"]);
    });

    test("control: a cleanup's own c.fatal() stops the re-run before the fn", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.cleanup(() => {
                    if (v === 0) {
                        cx.fatal("cleanup ends");
                    }
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(log).toEqual(["run0"]);
    });
});

describe("a child that a cleanup creates and that fails at creation", () => {
    /**
     * FAILS (pre-existing on a9865f8). Settled rule (round 3, endRun's
     * UNHANDLED): an owner's handler that declined a child's creation
     * error is not asked again when the owner rethrows it. Here the error
     * escapes the creation inside the owner's cleanup on its re-run:
     * failStart walks the owner's handlers and the root's, then callAll()
     * takes the escape as a cleanup error and clearRun (internal.js ~4270)
     * asks the owner's handlers a second time with the same Defect.
     */
    test("the owner's handler is asked once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            r.effect((cx) => {
                cx.val(s);
                cx.recover((err) => {
                    log.push("owner:" + err.error);
                    throw err;
                });
                cx.cleanup(() => {
                    cx.effect(() => {
                        throw "child";
                    });
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("child");
        expect(log).toEqual(["owner:child", "root:child"]);
    });

    /** FAILS (pre-existing on a9865f8): same culprit, clearRun ~4270, through a child's cleanup. */
    test("created on the owner by a child's cleanup: the owner's handler is asked once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            r.effect((cx) => {
                cx.val(s);
                cx.recover((err) => {
                    log.push("owner:" + err.error);
                    throw err;
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        cx.effect(() => {
                            throw "sibling";
                        });
                    });
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("sibling");
        expect(log).toEqual(["owner:sibling", "root:sibling"]);
    });

    test("control: a handler that takes it lets the owner re-run", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("run" + cx.val(s));
                cx.recover((err) => {
                    log.push("owner:" + err.error);
                });
                cx.cleanup(() => {
                    cx.effect(() => {
                        throw "child";
                    });
                });
            });
        });
        expect(thrown(() => s.set(1))).toBe(null);
        expect(log).toEqual(["run0", "owner:child", "run1"]);
    });
});

describe("a creation error rethrown in an ended tree", () => {
    /**
     * FAILS (regression from daca369; on a9865f8 no handler was asked).
     * README "Fatal errors": "No handler is asked." Culprit: endRun
     * (internal.js ~6550): the UNHANDLED branch, which daca369 taught to
     * ask the handlers registered after the decline, skips the
     * isKilled() check of the other branch, so a handler of an ended tree
     * is asked, and what it throws goes on to the root's handlers.
     */
    test("an owner that ends its tree and rethrows a child's creation error asks no handler", () => {
        const s = signal(0);
        const log = [];
        const a = root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                if (err.error === "child") {
                    throw err;
                }
            });
            r.effect((cx) => {
                if (cx.val(s) === 0) {
                    return;
                }
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) {
                    cx.recover((err) => {
                        log.push("late:" + err.error);
                        throw "replaced";
                    });
                    try {
                        cx.fatal("ended");
                    } catch (f) {}
                    throw e;
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["ended"]);
        expect(a.is(DISPOSED)).toBe(true);
        /** Only the walk made before the tree ended. */
        expect(log).toEqual(["root:child"]);
    });
});

describe("a handler an owner further up registers after declining a creation error", () => {
    /**
     * FAILS (pre-existing on a9865f8; daca369 only covers the direct
     * owner). Settled rule: "a handler an owner registers after it
     * declined a child's creation error is asked on rethrow". The root
     * declined the child's error too, then registered a new handler
     * before the effect rethrew it. Culprit: endRun (internal.js ~6556):
     * the UNHANDLED branch only bubbles when the effect's own new
     * handlers replaced the error; UNHANDLED_COUNT is the direct owner's
     * count, so the root's new handler is never asked.
     */
    test("in a flush: the root's handler registered after the decline is asked", () => {
        const s = signal(0);
        const log = [];
        let a;
        a = root((r) => {
            r.recover((err) => {
                log.push("h1:" + err.error);
                throw err;
            });
            r.effect((cx) => {
                if (cx.val(s) === 0) {
                    return;
                }
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) {
                    r.recover((err) => {
                        log.push("h2:" + err.error);
                    });
                    throw e;
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBe(null);
        expect(log).toEqual(["h1:child", "h2:child"]);
        expect(a.is(DISPOSED)).toBe(false);
    });

    /** FAILS (pre-existing on a9865f8): same culprit, endRun ~6556, at creation inside root(). */
    test("at creation: root() returns, as the late handler takes it", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.recover((err) => {
                    log.push("h1:" + err.error);
                    throw err;
                });
                r.effect((cx) => {
                    try {
                        cx.effect(() => {
                            throw "child";
                        });
                    } catch (e) {
                        r.recover((err) => {
                            log.push("h2:" + err.error);
                        });
                        throw e;
                    }
                });
            })
        );
        expect(err).toBe(null);
        expect(log).toEqual(["h1:child", "h2:child"]);
    });

    test("control: the direct owner's late handler is asked (daca369)", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 0) {
                    return;
                }
                try {
                    cx.effect(() => {
                        throw "child";
                    });
                } catch (e) {
                    cx.recover((err) => {
                        log.push("late:" + err.error);
                    });
                    throw e;
                }
            });
        });
        expect(thrown(() => s.set(1))).toBe(null);
        expect(log).toEqual(["late:child"]);
    });
});

describe("a failing node whose disposal waits for a child's shield", () => {
    /**
     * FAILS (pre-existing on a9865f8; e869cdd only covers a node that is
     * shielded itself). README "c.cleanup()": "It never replaces an
     * error: if the node is failing already, the cleanup's error is
     * dropped and the first one kept". Culprit: endRun (internal.js
     * ~6590): teardown() of a node locked by a child's shield only defers
     * the disposal; when the shield releases, disposeHeld (~6309)
     * raise()s the cleanup's error to the owners, so the handler that
     * took the failure is asked again with the cleanup's error.
     */
    test("an effect that fails at creation, handled by the root: its cleanup's error is dropped once the child's shield ends", async () => {
        const log = [];
        let release;
        let eff;
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
            });
            eff = r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("cleanup");
                    throw "cleanup";
                });
                cx.spawn(async (cx2) => {
                    cx2.shield();
                    await cx2.suspend(new Promise((r) => (release = r)));
                    log.push("child done");
                });
                throw "fails";
            });
        });
        expect(eff.is(DISPOSED)).toBe(false);
        release();
        await settle();
        expect(eff.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["root:fails", "child done", "cleanup"]);
    });

    /** FAILS (pre-existing on a9865f8): same culprit, endRun ~6590 / disposeHeld ~6309, for a spawn failing after an await. */
    test("a spawn that fails after an await while its child shields: its cleanup's error is dropped", async () => {
        const log = [];
        let release;
        let fail;
        let sp;
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
            });
            sp = r.spawn(async (cx) => {
                cx.cleanup(() => {
                    log.push("cleanup");
                    throw "cleanup";
                });
                cx.spawn(async (cx2) => {
                    cx2.shield();
                    await cx2.suspend(new Promise((r) => (release = r)));
                    log.push("child done");
                });
                await cx.suspend(new Promise((_, j) => (fail = j)));
            });
        });
        fail("fails");
        await settle();
        expect(sp.is(DISPOSED)).toBe(false);
        release();
        await settle();
        expect(sp.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["root:fails", "child done", "cleanup"]);
    });

    test("control: a node that fails with no shield under it drops its cleanup's error at once", () => {
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("cleanup");
                    throw "cleanup";
                });
                throw "fails";
            });
        });
        expect(log).toEqual(["root:fails", "cleanup"]);
    });
});

describe("a spawn's failed run that its own handler recovers, and c.defer()", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "c.defer()": the deferred
     * dependency "is registered at settle time after the async work
     * completes"; "Recovery": "Handled by the node's own handler, the node
     * survives", and the example's comment "retries on the next token
     * change". A task subscribes its deferred deps on a failed settle
     * (ComputeProto._settle). Culprit: EffectProto._settle (internal.js
     * ~3532): the FLAG_ERROR branch returns before settleDeps(), so the
     * surviving spawn never subscribes the dep it deferred.
     */
    test("it reacts to the deferred dep once it survived the failure", async () => {
        const tok = signal("a");
        const log = [];
        let fail;
        root((r) => {
            r.spawn(async (cx) => {
                const t = cx.defer(tok);
                log.push("run " + t);
                cx.recover((err) => {
                    log.push("handled " + err.error);
                });
                await cx.suspend(new Promise((_, j) => (fail = j)));
            });
        });
        fail("net");
        await settle();
        tok.set("b");
        await settle();
        expect(log).toEqual(["run a", "handled net", "run b"]);
    });

    /** FAILS (pre-existing on a9865f8): same culprit, EffectProto._settle ~3532. */
    test("a deferred dep that changed during the failed run re-runs it after the settle", async () => {
        const tok = signal("a");
        const log = [];
        let fail;
        root((r) => {
            r.spawn(async (cx) => {
                const t = cx.defer(tok);
                log.push("run " + t);
                cx.recover((err) => {
                    log.push("handled " + err.error);
                });
                await cx.suspend(new Promise((_, j) => (fail = j)));
            });
        });
        tok.set("b");
        fail("net");
        await settle();
        expect(log).toEqual(["run a", "handled net", "run b"]);
    });

    test("control: a successful run re-runs when its deferred dep changed meanwhile", async () => {
        const tok = signal("a");
        const log = [];
        let ok;
        root((r) => {
            r.spawn(async (cx) => {
                const t = cx.defer(tok);
                log.push("run " + t);
                await cx.suspend(new Promise((res) => (ok = res)));
            });
        });
        tok.set("b");
        ok(1);
        await settle();
        expect(log).toEqual(["run a", "run b"]);
    });

    test("control: a task's failed settle subscribes its deferred dep", async () => {
        const tok = signal("a");
        const log = [];
        let fail;
        root((r) => {
            const t = r.task(async (cx) => {
                const v = cx.defer(tok);
                log.push("run " + v);
                await cx.suspend(new Promise((_, j) => (fail = j)));
                return v;
            });
            r.effect((cx) => {
                cx.rejected(t);
            });
        });
        fail("net");
        await settle();
        tok.set("b");
        await settle();
        expect(log).toEqual(["run a", "run b"]);
    });
});

describe("several c.fatal() in one write at idle", () => {
    /**
     * FAILS (pre-existing on a9865f8, where the second tree was not even
     * reached; d4f8956 now tears it down but still drops its error).
     * README "Fatal errors": "The flush throws a Fatal once it ends: an
     * object whose errors holds what each c.fatal(x) of the flush was
     * given, one or several". The same write in a batch gives both.
     * Culprit: a plain r.set(v) at idle resumes the waiters in a
     * transaction (settleNotify pass 4); each waiter task's settle calls
     * flush() (ComputeProto._settle, internal.js ~3023), which drains at
     * once and throws a Fatal of its own, and resumeWaiters (~5367) keeps
     * only the first.
     */
    test("two trees ended by readers of two waiter tasks: the Fatal holds both errors", async () => {
        const res = resource(0, async (cx) => {
            await cx.suspend(never());
            return 1;
        });
        const make = (name) =>
            root((r) => {
                const t = r.task((cx) => cx.suspend(res, (v) => v * 10));
                r.effect((cx) => {
                    if (cx.val(t) === 50) {
                        cx.fatal(name);
                    }
                });
            });
        const a = make("A ends");
        const b = make("B ends");
        await settle();
        const err = thrown(() => res.set(5));
        expect(a.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["A ends", "B ends"]);
    });

    test("control: the same write in a batch throws one Fatal with both", async () => {
        const res = resource(0, async (cx) => {
            await cx.suspend(never());
            return 1;
        });
        const make = (name) =>
            root((r) => {
                const t = r.task((cx) => cx.suspend(res, (v) => v * 10));
                r.effect((cx) => {
                    if (cx.val(t) === 50) {
                        cx.fatal(name);
                    }
                });
            });
        make("A ends");
        make("B ends");
        await settle();
        const err = thrown(() => batch(() => res.set(5)));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["A ends", "B ends"]);
    });
});

describe("c.fatal() values and repeats", () => {
    test("c.fatal() with no value: the Fatal holds one undefined", () => {
        const err = thrown(() =>
            root((r) => {
                r.effect((cx) => {
                    cx.fatal();
                });
            })
        );
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual([void 0]);
    });

    test("c.fatal() given a PANIC Defect escalates its error", () => {
        const s = signal(0);
        root((r) => {
            const bad = r.compute(() => {
                throw "deep";
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal(cx.rejected(bad));
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["deep"]);
    });

    test("a run that catches its own c.fatal() and calls it again: both errors are in the Fatal", () => {
        const s = signal(0);
        const a = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    try {
                        cx.fatal("first");
                    } catch (e) {}
                    cx.fatal("second");
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.errors).toEqual(["first", "second"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an Error given to c.fatal() keeps its identity in the Fatal", () => {
        const boom = new Error("offline");
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal(boom);
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.errors[0]).toBe(boom);
    });

    test("c.fatal() of a root on its kept context at idle, after the root fn returned: the caller gets the Fatal at once", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            r.effect((cx) => {
                cx.cleanup(() => log.push("effect cleanup"));
            });
        });
        const err = thrown(() => r.fatal("later"));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["later"]);
        expect(log).toEqual(["effect cleanup", "root cleanup"]);
        expect(r.is(DISPOSED)).toBe(true);
    });
});

describe("c.fatal() reached through other contexts", () => {
    test("in a stale compute pulled by get() at idle, closing over its root: get() throws the Fatal", () => {
        const s = signal(0);
        let comp;
        const a = root((r) => {
            comp = r.compute((cx) => {
                if (cx.val(s) === 1) {
                    r.fatal("from compute");
                }
                return cx.val(s);
            });
        });
        s.set(1);
        const err = thrown(() => comp.get());
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["from compute"]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("in onReject of a callback await on a failing task: no handler is asked and the batch that failed it gets the Fatal", async () => {
        const seen = [];
        let fail;
        const a = root((r) => {
            r.recover((err) => seen.push(err));
            const t = r.task((cx) => {
                cx.suspend((res, rej) => {
                    fail = rej;
                });
            });
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                cx.suspend(
                    t,
                    () => {},
                    () => {
                        cx.fatal("onReject ends");
                    }
                );
            });
        });
        await settle();
        const err = thrown(() => batch(() => fail("net")));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["onReject ends"]);
        expect(seen).toEqual([]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("in a paused effect's resume() at idle: resume() throws the Fatal", () => {
        const s = signal(0);
        let eff;
        const a = root((r) => {
            eff = r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("on resume");
                }
            });
        });
        eff.pause();
        s.set(1);
        const err = thrown(() => eff.resume());
        expect(err).toBeInstanceOf(Fatal);
        expect(a.is(DISPOSED)).toBe(true);
    });

    test("in a recover handler of an effect on the global c at creation: the creator gets the Fatal, the effect is disposed", () => {
        let eff;
        const log = [];
        const err = thrown(() => {
            eff = c.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.recover(() => {
                    cx.fatal("from handler");
                });
                throw "first run";
            });
        });
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["from handler"]);
        expect(log).toEqual(["cleanup"]);
    });

    test("an action whose fn ends another tree: the action survives and keeps reacting", () => {
        const s = signal(0);
        const log = [];
        const other = root(() => {});
        const a = root((r) => {
            r.action((cx) => {
                const v = cx.val(s);
                log.push("act" + v);
                if (v === 1) {
                    other.fatal("other ends");
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(other.is(DISPOSED)).toBe(true);
        expect(a.is(DISPOSED)).toBe(false);
        s.set(2);
        expect(log).toEqual(["act0", "act1", "act2"]);
    });

    test("resume() of a paused effect of a tree ended earlier in the flush runs nothing", () => {
        const s = signal(0);
        const log = [];
        let paused;
        const a = root((r) => {
            paused = r.effect((cx) => {
                log.push("a" + cx.val(s));
            });
        });
        paused.pause();
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    try {
                        a.fatal("a ends");
                    } catch (e) {}
                    paused.resume();
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.errors).toEqual(["a ends"]);
        expect(log).toEqual(["a0"]);
        expect(a.is(DISPOSED)).toBe(true);
    });
});

describe("fatal and shields", () => {
    test("a sibling's c.fatal() ends a shield in flight: its controller is aborted, its cleanup runs, it never resumes", async () => {
        const s = signal(0);
        const log = [];
        let ctrl;
        let release;
        const a = root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                ctrl = cx.controller();
                cx.cleanup(() => log.push("cleanup aborted=" + ctrl.signal.aborted));
                await cx.suspend(new Promise((r) => (release = r)));
                log.push("resumed");
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("sibling ends");
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.errors).toEqual(["sibling ends"]);
        expect(a.is(DISPOSED)).toBe(true);
        release();
        await settle();
        expect(log).toEqual(["cleanup aborted=true"]);
    });

    test("c.fatal() on a root whose plain dispose() waits for a shield: the tree goes at once", async () => {
        const log = [];
        let release;
        const a = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(new Promise((r) => (release = r)));
                log.push("resumed");
            });
        });
        a.dispose();
        expect(a.is(DISPOSED)).toBe(false);
        const err = thrown(() => a.fatal("now"));
        expect(err).toBeInstanceOf(Fatal);
        expect(a.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["root cleanup"]);
        release();
        await settle();
        expect(log).toEqual(["root cleanup"]);
    });

    test("a shielded child that fails at creation, handled by its own handler, does not lock its owner", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("P" + cx.val(s));
                cx.effect((cx2) => {
                    cx2.recover((err) => log.push("C:" + err.error));
                    cx2.shield();
                    throw "c" + s.get();
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["P0", "C:c0", "P1", "C:c1"]);
    });

    test("a shielded child whose finalizer throws, handled by the root: the child is disposed and the owner re-runs", () => {
        const s = signal(0);
        const log = [];
        let child;
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => {
                log.push("P" + cx.val(s));
                child = cx.effect((cx2) => {
                    cx2.shield();
                    cx2.finalize(() => {
                        throw "fin";
                    });
                });
            });
        });
        const first = child;
        expect(first.is(DISPOSED)).toBe(true);
        s.set(1);
        expect(log).toEqual(["P0", "root:fin", "P1", "root:fin"]);
    });

    test("a shielded spawn whose own handler declines after an await: the root takes it, the spawn goes, its owner's deferred re-run replays", async () => {
        const s = signal(0);
        const log = [];
        let fail;
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => {
                log.push("P" + cx.val(s));
                if (s.get() === 0) {
                    cx.spawn(async (cx2) => {
                        cx2.shield();
                        cx2.recover((err) => {
                            log.push("own:" + err.error);
                            throw err;
                        });
                        await cx2.suspend(new Promise((_, j) => (fail = j)));
                    });
                }
            });
        });
        s.set(1);
        expect(log).toEqual(["P0"]);
        fail("late");
        await settle();
        expect(log).toEqual(["P0", "own:late", "root:late", "P1"]);
    });
});

describe("errors at creation", () => {
    test("an effect that disposes itself in its first run and then throws: the creator gets the error, its cleanup runs once", () => {
        const log = [];
        const err = thrown(() =>
            c.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.dispose();
                throw "x";
            })
        );
        expect(err.error).toBe("x");
        expect(log).toEqual(["cleanup"]);
        expect(unrelatedWrite()).toBe(null);
    });

    test("a spawn whose sync part throws: the creator gets nothing, the handler sees it once the rejection settles", async () => {
        const log = [];
        let sp;
        const err = thrown(() =>
            root((r) => {
                r.recover((err) => log.push("root:" + err.error));
                sp = r.spawn(async () => {
                    throw "sync part";
                });
            })
        );
        expect(err).toBe(null);
        await settle();
        expect(log).toEqual(["root:sync part"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("an effect created by a root's handler during a flush runs, and reacts later", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => {
                r.effect((cx) => {
                    log.push("banner " + err.error + " " + cx.val(s));
                });
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw "bad";
                }
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual(["banner bad 1", "banner bad 2"]);
    });

    test("an effect created in a root's cleanup during its dispose(): the cleanup fails with an ILLEGAL_READ PANIC, which the root's handler sees", () => {
        const seen = [];
        const a = root((r) => {
            r.recover((err) => seen.push(err));
            r.cleanup(() => {
                r.effect(() => {});
            });
        });
        expect(thrown(() => a.dispose())).toBe(null);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBeInstanceOf(Error);
    });

    test("a root fn that registers its handler after a child failed: root() throws, the late handler is not asked for the past error", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.effect(() => {
                    throw "early";
                });
                r.recover((err) => log.push(err.error));
            })
        );
        expect(err.error).toBe("early");
        expect(log).toEqual([]);
    });

    test("an action at creation on a root with a handler that rethrows: root() throws once, the root is disposed", () => {
        const log = [];
        let a;
        const err = thrown(() => {
            a = root((r) => {
                r.cleanup(() => log.push("cleanup"));
                r.recover((err) => {
                    log.push("root:" + err.error);
                    throw err;
                });
                r.action(() => {
                    throw "act";
                });
            });
        });
        expect(err.error).toBe("act");
        expect(log).toEqual(["root:act", "cleanup"]);
    });
});

describe("recover handlers", () => {
    test("a handler registered on a root's kept context after its fn returned is asked for later errors", () => {
        const s = signal(0);
        const log = [];
        const a = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw "later";
                }
            });
        });
        a.recover((err) => log.push(err.error));
        expect(thrown(() => s.set(1))).toBe(null);
        expect(log).toEqual(["later"]);
    });

    test("a handler of tree A that ends another tree while handling a teardown error on re-run: A's next handler gets the same error", () => {
        const s = signal(0);
        const other = root(() => {});
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover(() => {
                    other.fatal("other ends");
                });
                cx.recover((err) => log.push("second:" + err.error));
                cx.cleanup(() => {
                    if (v === 0) {
                        throw "cleanup";
                    }
                });
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(other.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["second:cleanup"]);
    });

    test("a handler that pauses its own node: it survives paused, and resume() runs it with the latest value", () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover(() => {
                    eff.pause();
                });
                if (v === 1) {
                    throw "pause me";
                }
            });
        });
        s.set(1);
        s.set(2);
        s.set(3);
        expect(log).toEqual(["run0", "run1"]);
        eff.resume();
        expect(log).toEqual(["run0", "run1", "run3"]);
    });

    test("a handler that registers a cleanup on its failing node, declined to the root: the cleanup runs at the teardown", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.recover((err) => {
                        cx.cleanup(() => log.push("late cleanup"));
                        throw err;
                    });
                    throw "x";
                }
            });
        });
        s.set(1);
        expect(log).toEqual(["root:x", "late cleanup"]);
    });

    test("a handler that returns a rejected promise has handled the error", async () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                const v = cx.val(s);
                log.push("run" + v);
                cx.recover(async () => {
                    log.push("async handler");
                });
                if (v === 1) {
                    throw "x";
                }
            });
        });
        expect(thrown(() => s.set(1))).toBe(null);
        expect(eff.is(DISPOSED)).toBe(false);
        s.set(2);
        expect(log).toEqual(["run0", "run1", "async handler", "run2"]);
    });

    test("an effect's handler refreshing it in a loop is stopped by the runaway guard, and the engine recovers", () => {
        const s = signal(0);
        let eff;
        let runs = 0;
        root((r) => {
            eff = r.effect((cx) => {
                runs++;
                cx.recover(() => {
                    eff.refresh();
                });
                if (cx.val(s) === 1) {
                    throw "again";
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).not.toBe(null);
        expect(runs > 1000).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("Defect identity in async shapes", () => {
    test("an array await where one task fails: the spawn's handler gets the task's very Defect", async () => {
        const seen = [];
        let fail;
        let t2;
        root((r) => {
            const t1 = r.task(async (cx) => {
                await cx.suspend(tick());
                return 1;
            });
            t2 = r.task(async (cx) => {
                await cx.suspend(new Promise((_, j) => (fail = j)));
                return 2;
            });
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err));
                await cx.suspend([t1, t2]);
            });
        });
        fail("second");
        await settle();
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0]).toBe(t2.get());
        expect(seen[0].error).toBe("second");
    });

    test("onReject that returns a value recovers a task: it holds the value, not an error", async () => {
        let fail;
        let t;
        root((r) => {
            const src = r.task(async (cx) => {
                await cx.suspend(new Promise((_, j) => (fail = j)));
                return 1;
            });
            t = r.task((cx) =>
                cx.suspend(
                    src,
                    (v) => v,
                    (err) => "fallback " + err.error
                )
            );
            r.effect((cx) => {
                cx.val(t);
            });
        });
        fail("net");
        await settle();
        expect(t.is(ERROR)).toBe(false);
        expect(t.get()).toBe("fallback net");
    });

    test("a task's step callback that throws a PANIC Defect: the task holds that very Defect", async () => {
        let ok;
        let t;
        let boom;
        root((r) => {
            const src = r.task(async (cx) => {
                await cx.suspend(new Promise((res) => (ok = res)));
                return 1;
            });
            t = r.task((cx) =>
                cx.suspend(src, () => {
                    try {
                        cx.panic("step");
                    } catch (e) {
                        boom = e;
                        throw e;
                    }
                })
            );
            r.effect((cx) => {
                cx.rejected(t);
            });
        });
        ok(1);
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(t.get()).toBe(boom);
        expect(boom.type).toBe(PANIC);
    });

    test("a compute's c.panic(x): readers see a PANIC whose error is x, and get() returns it without throwing", () => {
        const s = signal(0);
        let comp;
        const seen = [];
        root((r) => {
            comp = r.compute((cx) => {
                if (cx.val(s) === 1) {
                    cx.panic("compute panic");
                }
                return cx.val(s);
            });
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                cx.val(comp);
            });
        });
        s.set(1);
        const d = comp.get();
        expect(d.type).toBe(PANIC);
        expect(d.error).toBe("compute panic");
        expect(seen[0]).toBe(d);
    });

    test("a spawn awaiting a promise that rejects with an Error: the handler's Defect holds that very Error", async () => {
        const boom = new Error("net");
        const seen = [];
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err));
                await cx.suspend(Promise.reject(boom));
            });
        });
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe(boom);
    });

    test("a refused task awaited by a task: the outer task holds the same REFUSE", async () => {
        let inner;
        let outer;
        root((r) => {
            inner = r.task(async (cx) => {
                await cx.suspend(tick());
                return cx.refuse("nope");
            });
            outer = r.task(async (cx) => {
                return await cx.suspend(inner);
            });
            r.effect((cx) => {
                cx.rejected(outer);
            });
        });
        await settle();
        await settle();
        expect(inner.get().type).toBe(REFUSE);
        expect(outer.get()).toBe(inner.get());
    });
});

describe("root() whose fn throws, and a Fatal from its teardown", () => {
    /**
     * FAILS (pre-existing on a9865f8). README "Fatal errors": the Fatal
     * "comes before any other error of the flush. It goes to whoever
     * started the flush: the write, root(), ..."; commitThrow() doc: a
     * run's error wins over its flush's, "unless it is a Fatal, which a
     * flush always throws first". Inside a batch root() does throw the
     * Fatal. Culprit: startRoot (internal.js ~6403) swallows whatever
     * root.dispose() throws, a Fatal included, so at idle root() throws
     * the setup error and tree B's end is never reported.
     */
    test("at idle: root() throws the Fatal of a tree its cleanup ended", () => {
        const b = root(() => {});
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => {
                    b.fatal("b ends");
                });
                throw "setup";
            })
        );
        expect(b.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["b ends"]);
    });

    /** FAILS (pre-existing on a9865f8): same culprit, startRoot ~6403, through a child's cleanup. */
    test("at idle: the same through a child effect's cleanup", () => {
        const b = root(() => {});
        const err = thrown(() =>
            root((r) => {
                r.effect((cx) => {
                    cx.cleanup(() => {
                        b.fatal("b ends");
                    });
                });
                throw "setup";
            })
        );
        expect(b.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
    });

    test("control: inside a batch, the Fatal wins over the setup error", () => {
        const b = root(() => {});
        const err = thrown(() =>
            batch(() => {
                root((r) => {
                    r.cleanup(() => {
                        b.fatal("b ends");
                    });
                    throw "setup";
                });
            })
        );
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["b ends"]);
    });

    test("control: a plain teardown error is dropped, the setup error wins", () => {
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => {
                    throw "cleanup";
                });
                throw "setup";
            })
        );
        expect(err).toBe("setup");
        expect(unrelatedWrite()).toBe(null);
    });
});

describe("errors thrown to idle callers", () => {
    test("refresh() at idle of an effect whose re-run fails unhandled: refresh() throws, the effect is disposed", () => {
        let eff;
        let n = 0;
        root((r) => {
            eff = r.effect(() => {
                if (n++ === 1) {
                    throw "refreshed";
                }
            });
        });
        const err = thrown(() => eff.refresh());
        expect(err.error).toBe("refreshed");
        expect(eff.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("notify() at idle of a signal whose reader fails unhandled: notify() throws", () => {
        const s = signal({ n: 0 }, true);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s).n === 1) {
                    throw "mutated";
                }
            });
        });
        s.get().n = 1;
        const err = thrown(() => s.notify());
        expect(err.error).toBe("mutated");
    });

    test("resume() at idle of a paused effect whose re-run fails unhandled: resume() throws, the effect is disposed", () => {
        const s = signal(0);
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw "on resume";
                }
            });
        });
        eff.pause();
        s.set(1);
        const err = thrown(() => eff.resume());
        expect(err.error).toBe("on resume");
        expect(eff.is(DISPOSED)).toBe(true);
    });

    test("a contextual write at idle after an await whose reader fails unhandled: the spawn's own handler sees it", async () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw "reader";
                }
            });
        });
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err.error));
                await cx.suspend(tick());
                cx.set(s, 1);
            });
        });
        await settle();
        expect(seen).toEqual(["reader"]);
    });

    test("a get() of an errored compute at idle returns the Defect without throwing", () => {
        const comp = c.compute(() => {
            throw "boom";
        });
        let v;
        expect(thrown(() => (v = comp.get()))).toBe(null);
        expect(v.type).toBe(PANIC);
        expect(v.error).toBe("boom");
    });
});

describe("dispose(true) and errors, more shapes", () => {
    test("dispose(true) of a locked root whose own handler takes the cleanup error: nothing is thrown", async () => {
        const seen = [];
        const a = root((r) => {
            r.recover((err) => seen.push(err.error));
            r.cleanup(() => {
                throw "cleanup";
            });
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(never());
            });
        });
        expect(thrown(() => a.dispose(true))).toBe(null);
        expect(a.is(DISPOSED)).toBe(true);
        expect(seen).toEqual(["cleanup"]);
        expect(unrelatedWrite()).toBe(null);
    });

    test("dispose(true) inside a recover handler during a flush: the locked tree goes, the writer gets its teardown error", () => {
        const s = signal(0);
        const locked = lockedRoot(() => {
            throw "locked cleanup";
        });
        root((r) => {
            r.recover(() => {
                locked.dispose(true);
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    throw "trigger";
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(locked.is(DISPOSED)).toBe(true);
        expect(err.error).toBe("locked cleanup");
        expect(unrelatedWrite()).toBe(null);
    });

    test("dispose(true) of a shielded spawn whose in-flight finalizer ends another tree: dispose(true) throws the Fatal", async () => {
        const other = root(() => {});
        let sp;
        root((r) => {
            sp = r.spawn(async (cx) => {
                cx.shield();
                cx.finalize(() => {
                    other.fatal("other ends");
                });
                await cx.suspend(never());
            });
        });
        const err = thrown(() => sp.dispose(true));
        expect(sp.is(DISPOSED)).toBe(true);
        expect(other.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["other ends"]);
    });
});

describe("documented current behaviour (see the questions)", () => {
    /**
     * Question: a callback reject called at idle by user code drops the
     * waiter's unhandled error, while the same call inside batch() throws
     * it. The settled rule only keeps the error when FLUSHING.
     */
    test("an effect's callback reject called at idle with no handler: the caller gets nothing, the effect is disposed", () => {
        let rej;
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                cx.suspend((res, j) => {
                    rej = j;
                });
            });
        });
        expect(thrown(() => rej("cb"))).toBe(null);
        expect(eff.is(DISPOSED)).toBe(true);
    });

    test("control: the same reject inside batch() throws the PANIC to the batch", () => {
        let rej;
        root((r) => {
            r.effect((cx) => {
                cx.suspend((res, j) => {
                    rej = j;
                });
            });
        });
        const err = thrown(() => batch(() => rej("cb")));
        expect(err.error).toBe("cb");
    });

    /**
     * Question: a write made by a spawn after an await is thrown back into
     * the spawn when a reader fails unhandled; when that reader is the
     * spawn's own child, the spawn's and the root's handlers have already
     * declined it, and are asked a second time. For a creation error the
     * engine avoids that (UNHANDLED).
     */
    test("a spawn's write after an await fails its own child: its handlers and the root's are asked twice", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            r.spawn(async (cx) => {
                cx.recover((err) => {
                    log.push("spawn:" + err.error);
                    throw err;
                });
                cx.effect((cx2) => {
                    if (cx2.val(s) === 1) {
                        throw "child";
                    }
                });
                await cx.suspend(tick());
                cx.set(s, 1);
            });
        });
        await settle();
        expect(log).toEqual(["spawn:child", "root:child", "spawn:child", "root:child"]);
    });

    /**
     * Question: README "Fatal errors" says nothing in an ended tree runs
     * again. A compute of the ended tree, pulled by another tree in the
     * same flush before the disposal, still runs its fn.
     */
    test("a compute of a tree ended earlier in the flush runs its fn when another tree reads it", () => {
        const s = signal(0);
        const log = [];
        let x;
        const a = root((r) => {
            x = r.compute((cx) => {
                log.push("x" + cx.val(s));
                return cx.val(s);
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.fatal("a ends");
                }
            });
        });
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
                log.push("b" + cx.val(x));
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.errors).toEqual(["a ends"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["x0", "b0", "x1", "b1"]);
    });

    /**
     * Question: startRoot() swallows any FATAL, assuming it is the new
     * root's own. A root created in an effect whose fn ends the effect's
     * tree survives half set up, its cleanups never run unless someone
     * disposes it, and the effect's code goes on after root() returns.
     */
    test("a root created in an effect whose fn calls the effect's c.fatal(): the inner root is left alive, the effect goes on", () => {
        const s = signal(0);
        const log = [];
        let inner = null;
        const a = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    inner = root((r2) => {
                        r2.cleanup(() => log.push("inner cleanup"));
                        cx.fatal("outer ends");
                        log.push("inner after");
                    });
                    log.push("outer after");
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err.errors).toEqual(["outer ends"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(inner.is(DISPOSED)).toBe(false);
        expect(log).toEqual(["outer after"]);
        inner.dispose();
        expect(log).toEqual(["outer after", "inner cleanup"]);
    });

    /**
     * Question: c.cleanup() on a disposed node runs at once, but
     * c.finalize() on one is stored and never runs.
     */
    test("a finalizer registered on a disposed effect's kept context never runs", () => {
        let kept;
        const r = root((r) => {
            r.effect((cx) => {
                kept = cx;
            });
        });
        r.dispose();
        const log = [];
        kept.finalize(() => log.push("fin"));
        expect(log).toEqual([]);
    });

    /**
     * Question: c.refuse() whose Defect the fn does not return leaves the
     * compute in ERROR with a plain value, which c.rejected() returns
     * though it is not a Defect.
     */
    test("c.refuse() whose Defect is not returned: the compute is ERROR with the returned value", () => {
        const comp = c.compute((cx) => {
            cx.refuse("x");
            return 5;
        });
        expect(comp.is(ERROR)).toBe(true);
        expect(comp.get()).toBe(5);
    });
});

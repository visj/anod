import { describe, describeSrc, test, expect, expectCollected, isFatal, errorsOf } from "#test-runner";
import { signal, root, batch, c, PANIC, FATAL, EAGER, DEFER, DISPOSED, LOADING, TRACKING } from "#anod";
import { signal as isignal, root as iroot, c as ic } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** What a thrown value says: a Defect's error message or value. */
function said(err) {
    const e = err !== null && typeof err === "object" && "error" in err ? err.error : err;
    return e instanceof Error ? e.message : e;
}

function catchOf(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

const ILLEGAL = "Cannot read a disposed node or yourself";

describe("actions own cleanups", () => {
    /** README, Action: the root or effect that creates it disposes it;
     *  README, c.cleanup(): children go before the owner's cleanups, in
     *  reverse creation order. */
    test("an action's cleanup runs among its owner's children, before the owner's cleanups", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                c.val(t);
                c.cleanup(() => log.push("owner"));
                c.action((c) => {
                    c.val(s);
                    c.cleanup(() => log.push("action"));
                });
                c.effect((c) => {
                    c.cleanup(() => log.push("effect"));
                });
            });
        });
        t.set(1);
        expect(log).toEqual(["effect", "action", "owner"]);
    });

    /** README, c.cleanup(): on a re-run, a child's teardown error goes to
     *  the run's own handlers; handled there, the node re-runs. */
    test("an action's cleanup that throws on its owner's re-run goes to the owner's handler, and the owner re-runs", () => {
        const t = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                c.recover((e) => log.push("handled " + e.error));
                const v = c.val(t);
                c.action(() => {
                    c.cleanup(() => {
                        throw "boom" + v;
                    });
                });
                log.push("run" + v);
            });
        });
        t.set(1);
        expect(log).toEqual(["run0", "handled boom0", "run1"]);
    });

    /** README, Action: "A cleanup that throws fails the action's next run,
     *  and its error goes to the owner." Every other cleanup still runs. */
    test("an action's cleanup that throws fails its next run: every cleanup ran, the fn did not, and it is disposed", () => {
        const t = signal(0);
        const log = [];
        const errs = [];
        let a;
        root((c) => {
            c.recover((e) => errs.push(e.error));
            a = c.action((c) => {
                const v = c.val(t);
                log.push("run" + v);
                c.cleanup(() => {
                    log.push("first" + v);
                    if (v === 0) {
                        throw "x";
                    }
                });
                c.cleanup(() => log.push("second" + v));
            });
        });
        t.set(1);
        expect(log).toEqual(["run0", "second0", "first0"]);
        expect(errs).toEqual(["x"]);
        expect(a.is(DISPOSED)).toBe(true);
        t.set(2);
        expect(log.length).toBe(3);
    });

    /** README, c.cleanup(): "On dispose, it goes to the node's own
     *  handlers, then to the owners above it." An action has none of its
     *  own, so its owner's. */
    test("an action disposed directly whose cleanup throws: the owner's handler takes it, dispose() does not throw", () => {
        const errs = [];
        let a;
        root((c) => {
            c.recover((e) => errs.push(e.error));
            a = c.action((c) => {
                c.cleanup(() => {
                    throw "dz";
                });
            });
        });
        expect(catchOf(() => a.dispose())).toBe(null);
        expect(errs).toEqual(["dz"]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    /** README, c.cleanup(): unhandled, dispose() throws it once the
     *  disposal has finished. */
    test("an action on the global c whose cleanup throws on dispose: dispose() throws it as a PANIC", () => {
        const a = c.action((c) => {
            c.cleanup(() => {
                throw "g";
            });
        });
        const err = catchOf(() => a.dispose());
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("g");
        expect(err.inner).toBe(null);
        expect(a.is(DISPOSED)).toBe(true);
    });

    /** docs/1.0-api.md section 2: a cleanup that registers a cleanup during
     *  the node's own teardown runs it at once; on a re-run it waits for
     *  the next teardown (as an effect's, test/temp3). */
    test("an action's cleanup that registers a cleanup: on re-run it waits for the next teardown, on dispose it runs at once", () => {
        const t = signal(0);
        const log = [];
        let a;
        root((c) => {
            a = c.action((c) => {
                const v = c.val(t);
                c.cleanup(() => {
                    log.push("c" + v);
                    c.cleanup(() => log.push("inner" + v));
                });
            });
        });
        t.set(1);
        expect(log).toEqual(["c0"]);
        a.dispose();
        expect(log).toEqual(["c0", "c1", "inner1", "inner0"]);
    });

    /** README, is(): DISPOSED is a state, read on c inside a callback too. */
    test("an action's cleanup reads c.is(DISPOSED): false on re-run, true on dispose", () => {
        const t = signal(0);
        const log = [];
        let a;
        root((c) => {
            a = c.action((c) => {
                c.val(t);
                c.cleanup(() => log.push(c.is(DISPOSED)));
            });
        });
        t.set(1);
        a.dispose();
        expect(log).toEqual([false, true]);
    });

    /** Scheduling rule: a dispose made while busy waits for the run. The
     *  action's own cleanup asks during its re-run: the run goes on, then
     *  the action is torn down. */
    test("an action's cleanup that disposes the action on re-run: the run happens, then one teardown", () => {
        const t = signal(0);
        const log = [];
        let a;
        root((c) => {
            a = c.action((c) => {
                const v = c.val(t);
                log.push("run" + v);
                c.cleanup(() => {
                    log.push("clean" + v);
                    if (v === 0) {
                        a.dispose();
                    }
                });
            });
        });
        t.set(1);
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
        expect(a.is(DISPOSED)).toBe(true);
        t.set(2);
        expect(log.length).toBe(4);
    });

    /** README, c.refresh(): while the node's own run is busy, a refresh is
     *  queued and runs once the current work is done. */
    test("an action's c.refresh() from its cleanup on re-run queues exactly one more run", () => {
        const t = signal(0);
        const log = [];
        let n = 0;
        root((c) => {
            c.action((c) => {
                log.push("run" + c.val(t));
                c.cleanup(() => {
                    if (n++ === 0) {
                        c.refresh();
                    }
                });
            });
        });
        t.set(1);
        expect(log).toEqual(["run0", "run1", "run1"]);
    });

    /** README, Action: an error in an action goes to its owner's handlers
     *  and the action is disposed, as an effect would be: its teardown
     *  runs what the failed run registered. */
    test("an action that throws in its first run after registering a cleanup: the cleanup runs once, the owner goes on", () => {
        const log = [];
        const errs = [];
        root((c) => {
            c.recover((e) => errs.push(e.error));
            c.action((c) => {
                c.cleanup(() => log.push("clean"));
                throw "first";
            });
            log.push("after");
        });
        expect(log).toEqual(["clean", "after"]);
        expect(errs).toEqual(["first"]);
    });

    test("an action failing on re-run through a compute it reads: old and new cleanups each run once", () => {
        const s = signal(0);
        const log = [];
        const errs = [];
        let a;
        root((c) => {
            c.recover((e) => errs.push(e.error));
            const k = c.compute((c) => {
                if (c.val(s) === 1) {
                    throw "kx";
                }
                return c.val(s);
            });
            a = c.action((c) => {
                c.cleanup(() => log.push("pre"));
                const v = c.val(k);
                c.cleanup(() => log.push("post" + v));
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual(["post0", "pre", "pre"]);
        expect(errs).toEqual(["kx"]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    /** docs/1.0-api.md section 2: on a disposed node, c.cleanup() throws. */
    test("c.cleanup() on a disposed action's kept context throws, and the fn never runs", () => {
        let keep;
        let ran = false;
        const a = c.action((c) => {
            keep = c;
        });
        a.dispose();
        expect(() => keep.cleanup(() => (ran = true))).toThrow();
        expect(ran).toBe(false);
    });

    /** Scheduling rule: a queued sibling disposed in the same pass runs
     *  once, then is disposed: its old cleanup before that run, the run's
     *  own cleanup at the teardown. */
    test("an action disposed by an earlier sibling in the same pass: one more run, each cleanup once", () => {
        const s = signal(0);
        const log = [];
        let a;
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    a.dispose();
                }
            });
            a = c.action((c) => {
                const v = c.val(s);
                log.push("run" + v);
                c.cleanup(() => log.push("clean" + v));
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
    });

    /** README, c.shield(): a disposed subtree is frozen until the shield
     *  ends, then torn down: cleanups once, at the teardown. */
    test("an action under a root whose disposal waits on a shield: no run meanwhile, its cleanup once at the teardown", async () => {
        const s = signal(0);
        const d = deferred();
        const log = [];
        const r = root((c) => {
            c.cleanup(() => log.push("root"));
            c.action((c) => {
                const v = c.val(s);
                log.push("act" + v);
                c.cleanup(() => log.push("actc" + v));
            });
            c.spawn(async (c) => {
                c.shield();
                await c.suspend(d.promise);
                log.push("done");
            });
        });
        r.dispose();
        s.set(1);
        log.push("|");
        d.resolve();
        await settle();
        expect(log).toEqual(["act0", "|", "done", "actc0", "root"]);
    });

    test("an action torn down by its tree's c.fatal(): its cleanup runs once", () => {
        const s = signal(0);
        const log = [];
        let err = null;
        try {
            root((c) => {
                c.effect((c) => {
                    if (c.val(s) === 1) {
                        c.fatal("F");
                    }
                });
                c.action((c) => {
                    c.val(s);
                    c.cleanup(() => log.push("actc"));
                });
            });
            s.set(1);
        } catch (e) {
            err = e;
        }
        expect(isFatal(err)).toBe(true);
        expect(log).toEqual(["actc"]);
        s.set(2);
        expect(log).toEqual(["actc"]);
    });

    test("an action on the global c that throws on re-run: the write throws, its cleanups each ran once", () => {
        const s = signal(0);
        const log = [];
        const a = c.action((c) => {
            const v = c.val(s);
            c.cleanup(() => log.push("c" + v));
            if (v === 1) {
                throw "ax";
            }
        });
        const err = catchOf(() => s.set(1));
        expect(said(err)).toBe("ax");
        expect(log).toEqual(["c0", "c1"]);
        expect(a.is(DISPOSED)).toBe(true);
        s.set(2);
        expect(log).toEqual(["c0", "c1"]);
    });
});

describe("scheduling: a dispose made while busy waits", () => {
    /** Scheduling rule: while running, any dispose is scheduled for the
     *  next tick. The disposed nodes still read as live in the run. */
    test("disposals made in an effect's run, of every kind, land once the run is done", () => {
        const t = signal(0);
        let k, e2, a, r2;
        let during;
        root((c) => {
            k = c.compute(() => 1);
            e2 = c.effect(() => {});
            a = c.action(() => {});
            r2 = root(() => {});
            c.effect((c) => {
                if (c.val(t) === 1) {
                    k.dispose();
                    e2.dispose();
                    a.dispose();
                    r2.dispose();
                    during = [k.is(DISPOSED), e2.is(DISPOSED), a.is(DISPOSED), r2.is(DISPOSED), c.val(k)];
                }
            });
        });
        t.set(1);
        expect(during).toEqual([false, false, false, false, 1]);
        expect([k.is(DISPOSED), e2.is(DISPOSED), a.is(DISPOSED), r2.is(DISPOSED)]).toEqual([true, true, true, true]);
    });

    test("a compute disposed inside a batch still reads its value until the batch ends, then throws", () => {
        let k;
        const seen = [];
        root((c) => {
            k = c.compute(() => 7);
        });
        batch(() => {
            k.dispose();
            seen.push(k.is(DISPOSED), k.get());
        });
        expect(seen).toEqual([false, 7]);
        expect(k.is(DISPOSED)).toBe(true);
        expect(() => k.get()).toThrow();
    });

    /** The dispose drain comes before the queued runs: in a batch the
     *  disposal wins, whatever the order of the calls. */
    test("dispose() and refresh() of one effect in a batch, in either order: it never runs again", () => {
        const log = [];
        let e1, e2;
        root((c) => {
            e1 = c.effect(() => log.push("e1"));
            e2 = c.effect(() => log.push("e2"));
        });
        batch(() => {
            e1.dispose();
            e1.refresh();
            e2.refresh();
            e2.dispose();
        });
        expect(log).toEqual(["e1", "e2"]);
        expect(e1.is(DISPOSED)).toBe(true);
        expect(e2.is(DISPOSED)).toBe(true);
    });

    test("a compute refreshed then disposed in one batch does not run again", () => {
        let n = 0;
        let k;
        const s = signal(0);
        root((c) => {
            k = c.compute((c) => {
                n++;
                return c.val(s);
            });
            c.effect((c) => c.val(k));
        });
        batch(() => {
            k.refresh();
            k.dispose();
        });
        expect(n).toBe(1);
        s.set(1);
        expect(n).toBe(1);
    });

    /** Scheduling rule, for a spawn: it runs once in the pass, then its
     *  disposal aborts that run and drops its continuation. */
    test("a spawn disposed by an earlier sibling in the same pass: it starts once more, is aborted, never continues", async () => {
        const s = signal(0);
        const log = [];
        let sp;
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    sp.dispose();
                }
            });
            sp = c.spawn(async (c) => {
                const v = c.val(s);
                log.push("start" + v);
                c.controller().signal.addEventListener("abort", () => log.push("abort" + v));
                await c.suspend(tick());
                log.push("cont" + v);
            });
        });
        s.set(1);
        await settle();
        expect(log).toEqual(["start0", "abort0", "start1", "abort1"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    /** README, Root example: a root fn at idle is not a run; a write there
     *  flushes at once, and so does a dispose. */
    test("dispose() of a child in a root fn at idle applies at once", () => {
        let seen;
        root((c) => {
            const e = c.effect(() => {});
            e.dispose();
            seen = e.is(DISPOSED);
        });
        expect(seen).toBe(true);
    });

    /** docs/1.0-api.md section 2: creating a child on a disposed node
     *  throws; README, What the caller gets: a root() fn that throws
     *  reaches the caller as a PANIC holding the value thrown. */
    test("a root fn that disposes its own root, then creates a child: root() throws a PANIC, its cleanup ran once", () => {
        const log = [];
        let err = null;
        try {
            root((c) => {
                c.cleanup(() => log.push("rc"));
                c.dispose();
                log.push(c.is(DISPOSED));
                c.effect(() => log.push("child"));
            });
        } catch (e) {
            err = e;
        }
        expect(log).toEqual(["rc", true]);
        expect(err.type).toBe(PANIC);
        expect(said(err)).toBe(ILLEGAL);
    });

    test("an effect that disposes itself from its own handler in its first run, inside a root fn: disposed after that run", () => {
        const log = [];
        let e1 = null;
        root((c) => {
            e1 = c.effect((c) => {
                c.recover(() => {
                    log.push("own");
                    c.dispose();
                });
                c.cleanup(() => log.push("clean"));
                throw "first";
            });
            log.push("after " + e1.is(DISPOSED));
        });
        expect(log).toEqual(["own", "clean", "after true"]);
    });
});

describe("disposals asked in odd places", () => {
    /** README, c.suspend(): a continuation's own disposals land when the
     *  step ends, and its next c.suspend() stops it. */
    test("a child made in a spawn's continuation disposes the spawn: the disposal lands when the step ends", async () => {
        const log = [];
        let sp;
        root((c) => {
            sp = c.spawn(async (c) => {
                c.cleanup(() => log.push("sp-clean"));
                await c.suspend(tick());
                c.effect((c) => {
                    log.push("child1");
                    sp.dispose();
                    c.cleanup(() => log.push("child1-clean"));
                });
                log.push("after " + sp.is(DISPOSED));
                c.effect((c) => {
                    log.push("child2");
                    c.cleanup(() => log.push("child2-clean"));
                });
                await c.suspend(tick());
                log.push("next-step");
            });
        });
        await settle();
        expect(log).toEqual(["child1", "after false", "child2", "child2-clean", "child1-clean", "sp-clean"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("an owner's own handler disposes it after a child's cleanup failed on re-run: the re-run happens, then one teardown", () => {
        const s = signal(0);
        const log = [];
        let o;
        root((c) => {
            o = c.effect((c) => {
                const v = c.val(s);
                c.recover((e) => {
                    log.push("h:" + e.error);
                    o.dispose();
                });
                log.push("run" + v);
                c.cleanup(() => log.push("clean" + v));
                c.effect((c) => c.cleanup(() => {
                    if (v === 0) {
                        throw "ch";
                    }
                }));
            });
        });
        expect(catchOf(() => s.set(1))).toBe(null);
        expect(log).toEqual(["run0", "clean0", "h:ch", "run1", "clean1"]);
        expect(o.is(DISPOSED)).toBe(true);
    });

    test("an action's cleanup disposes its owner during the owner's re-run: the re-run happens, then one teardown", () => {
        const s = signal(0);
        const log = [];
        let o;
        root((c) => {
            o = c.effect((c) => {
                const v = c.val(s);
                log.push("run" + v);
                c.cleanup(() => log.push("oclean" + v));
                c.action(() => {
                    c.cleanup(() => {
                        log.push("aclean" + v);
                        if (v === 0) {
                            o.dispose();
                        }
                    });
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["run0", "aclean0", "oclean0", "run1", "aclean1", "oclean1"]);
        expect(o.is(DISPOSED)).toBe(true);
    });

    test("a child's cleanup that disposes its owner while the owner is being disposed is a no-op", () => {
        const log = [];
        let o;
        root((c) => {
            o = c.effect((c) => {
                c.cleanup(() => log.push("o"));
                c.effect((c) => c.cleanup(() => {
                    o.dispose();
                    o.dispose(true);
                    log.push("child");
                }));
            });
        });
        o.dispose();
        expect(log).toEqual(["child", "o"]);
    });

    /** Scheduling rule: two queued siblings disposing each other in one
     *  pass each run once, then each is torn down once. */
    test("two siblings that dispose each other in the same pass: each runs once, each is torn down once", () => {
        const s = signal(0);
        const log = [];
        let a, b;
        root((c) => {
            a = c.effect((c) => {
                const v = c.val(s);
                log.push("a" + v);
                c.cleanup(() => log.push("ac" + v));
                if (v === 1) {
                    b.dispose();
                }
            });
            b = c.effect((c) => {
                const v = c.val(s);
                log.push("b" + v);
                c.cleanup(() => log.push("bc" + v));
                if (v === 1) {
                    a.dispose();
                }
            });
        });
        s.set(1);
        s.set(2);
        expect(log.filter((x) => x === "a1").length).toBe(1);
        expect(log.filter((x) => x === "b1").length).toBe(1);
        expect(log.filter((x) => x === "ac1").length).toBe(1);
        expect(log.filter((x) => x === "bc1").length).toBe(1);
        expect(log).not.toContain("a2");
        expect(log).not.toContain("b2");
        expect(a.is(DISPOSED) && b.is(DISPOSED)).toBe(true);
    });

    test("a child that disposes itself and its owner in one run: its run ends, child torn down before the owner's cleanup, once each", () => {
        const s = signal(0);
        const log = [];
        let o, ch;
        root((c) => {
            o = c.effect((c) => {
                log.push("o");
                c.cleanup(() => log.push("oc"));
                ch = c.effect((c) => {
                    const v = c.val(s);
                    log.push("ch" + v);
                    c.cleanup(() => log.push("chc" + v));
                    if (v === 1) {
                        ch.dispose();
                        o.dispose();
                    }
                });
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual(["o", "ch0", "chc0", "ch1", "chc1", "oc"]);
    });

    /** The disposal drains before queued refreshes: the owner never runs
     *  again. */
    test("a child that refreshes and then disposes its owner: the owner is torn down and never re-runs", () => {
        const s = signal(0);
        const log = [];
        let o;
        root((c) => {
            o = c.effect((c) => {
                log.push("o");
                c.cleanup(() => log.push("oc"));
                c.effect((c) => {
                    if (c.val(s) === 1) {
                        o.refresh();
                        o.dispose();
                    }
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["o", "oc"]);
        expect(o.is(DISPOSED)).toBe(true);
    });

    test("an effect that disposes 1000 queued siblings: each runs once more, every cleanup twice, the root's list is purged", () => {
        const s = signal(0);
        let cleans = 0;
        let runs = 0;
        const list = [];
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    for (const n of list) {
                        n.dispose();
                    }
                }
            });
            for (let i = 0; i < 1000; i++) {
                list.push(c.effect((c) => {
                    c.val(s);
                    runs++;
                    c.cleanup(() => cleans++);
                }));
            }
        });
        s.set(1);
        expect(runs).toBe(2000);
        expect(cleans).toBe(2000);
        expect(list.every((n) => n.is(DISPOSED))).toBe(true);
        s.set(2);
        expect(runs).toBe(2000);
    });

    /** README, What the caller gets: a root() fn that throws reaches the
     *  caller as a PANIC; the root it made is disposed. */
    test("a root made in a cleanup during an idle dispose whose fn throws: it is disposed, and dispose() throws its error", () => {
        const log = [];
        let inner;
        const r = root((c) => {
            c.cleanup(() => {
                root((c2) => {
                    inner = c2;
                    c2.cleanup(() => log.push("inner-clean"));
                    throw "rootfn";
                });
            });
        });
        const err = catchOf(() => r.dispose());
        expect(log).toEqual(["inner-clean"]);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("rootfn");
        expect(inner.is(DISPOSED)).toBe(true);
    });

    test("a root made in a root fn is its own tree: disposing the outer leaves it", () => {
        const log = [];
        let inner;
        const r = root((c) => {
            inner = root((c) => c.cleanup(() => log.push("inner")));
            c.cleanup(() => log.push("outer"));
        });
        r.dispose();
        expect(log).toEqual(["outer"]);
        expect(inner.is(DISPOSED)).toBe(false);
        inner.dispose();
        expect(log).toEqual(["outer", "inner"]);
    });

    /** docs/1.0-api.md section 2: only reads and suspends through a
     *  context outside its run throw; a kept context still registers
     *  cleanups and creates children on a live node. */
    test("a live effect's kept context: a late cleanup and a late child both go with the next re-run", () => {
        const s = signal(0);
        const log = [];
        let keep;
        root((c) => {
            c.effect((c) => {
                keep = c;
                log.push("run" + c.val(s));
            });
        });
        keep.cleanup(() => log.push("late-clean"));
        keep.effect((c) => {
            log.push("late-child");
            c.cleanup(() => log.push("late-child-clean"));
        });
        s.set(1);
        expect(log).toEqual(["run0", "late-child", "late-child-clean", "late-clean", "run1"]);
    });

    /** docs/1.0-api.md section 2: reads through a context in a cleanup
     *  throw. */
    test("reads through c in a cleanup throw, for an effect, an action and a compute; c.pending() with no argument does not", () => {
        const s = signal(0);
        const t = signal(0);
        const out = [];
        const tryit = (tag, f) => {
            try {
                f();
                out.push(tag + ":ok");
            } catch (e) {
                out.push(tag + ":throws");
            }
        };
        let k;
        root((c) => {
            k = c.compute(() => 1);
            c.effect((c) => {
                c.val(t);
                c.cleanup(() => {
                    tryit("e.val", () => c.val(s));
                    tryit("e.rejected", () => c.rejected(k));
                    tryit("e.pending0", () => c.pending());
                });
            });
            c.action((c) => {
                c.val(t);
                c.cleanup(() => tryit("a.val", () => c.val(s)));
            });
            const kk = c.compute((c) => {
                c.val(t);
                c.cleanup(() => tryit("k.val", () => c.val(s)));
                return 1;
            });
            c.effect((c) => c.val(kk));
        });
        t.set(1);
        expect(out.slice().sort()).toEqual(["a.val:throws", "e.pending0:ok", "e.rejected:throws", "e.val:throws", "k.val:throws"]);
    });
});

describe("is(DISPOSED) and reads at each stage", () => {
    /** README, c.cleanup(): the nodes an effect or root created are disposed
     *  before its own cleanups run. */
    test("in a root's cleanup every child of every kind already reads DISPOSED", () => {
        const kids = [];
        let seen;
        const r = root((c) => {
            kids.push(c.compute(() => 1), c.task(async () => 1), c.effect(() => {}), c.spawn(async () => {}), c.action(() => {}));
            c.cleanup(() => {
                seen = kids.map((k) => k.is(DISPOSED));
            });
        });
        r.dispose();
        expect(seen).toEqual([true, true, true, true, true]);
    });

    test("a root's cleanup that reads the compute it created throws, and dispose() throws that once the teardown is done", () => {
        const log = [];
        const r = root((c) => {
            const k = c.compute(() => 5);
            c.cleanup(() => k.get());
            c.cleanup(() => log.push("other"));
        });
        const err = catchOf(() => r.dispose());
        expect(log).toEqual(["other"]);
        expect(err.type).toBe(PANIC);
        expect(said(err)).toBe(ILLEGAL);
        expect(r.is(DISPOSED)).toBe(true);
    });

    /** Children go in reverse creation order: a later child's cleanup can
     *  still read an earlier sibling. */
    test("a later child's cleanup reads an earlier sibling compute during the root's teardown", () => {
        const s = signal(5);
        let seen = null;
        const r = root((c) => {
            const k = c.compute((c) => c.val(s) * 2);
            c.effect((c) => {
                c.cleanup(() => {
                    seen = k.get();
                });
            });
        });
        r.dispose();
        expect(seen).toBe(10);
    });

    test("a finalizer of a spawn interrupted by dispose reads c.is(DISPOSED) as true; one interrupted by a re-run, false", async () => {
        const s = signal(0);
        const log = [];
        const r = root((c) => {
            c.spawn(async (c) => {
                const v = c.val(s);
                c.finalize(() => log.push(v + ":" + c.is(DISPOSED)));
                await c.suspend(new Promise(() => {}));
            });
        });
        s.set(1);
        r.dispose();
        expect(log).toEqual(["0:false", "1:true"]);
    });

    test("a task disposed in flight: DISPOSED, not LOADING, and reading it throws", async () => {
        let t;
        root((c) => {
            t = c.task(async (c) => await c.suspend(new Promise(() => {})));
        });
        expect(t.is(LOADING)).toBe(true);
        t.dispose();
        expect(t.is(DISPOSED)).toBe(true);
        expect(t.is(LOADING)).toBe(false);
        expect(t.is(TRACKING)).toBe(false);
        expect(() => t.get()).toThrow();
    });

    /** docs/1.0-api.md section 1: a disposed sender throws ILLEGAL_READ. */
    test("c.val(), c.pending() and c.rejected() of a disposed compute throw ILLEGAL_READ into the reader", () => {
        const t = signal(0);
        const out = [];
        let k;
        root((c) => {
            k = c.compute(() => 1);
            c.effect((c) => {
                if (c.val(t) === 1) {
                    for (const f of [() => c.val(k), () => c.pending(k), () => c.rejected(k), () => c.pending([k])]) {
                        try {
                            f();
                            out.push("ok");
                        } catch (e) {
                            out.push(said(e));
                        }
                    }
                }
            });
        });
        k.dispose();
        t.set(1);
        expect(out).toEqual([ILLEGAL, ILLEGAL, ILLEGAL, ILLEGAL]);
    });

    test("dispose() is idempotent for every kind: a second call, plain or forced, runs no cleanup again", () => {
        const log = [];
        let k, e, a, r;
        r = root((c) => {
            k = c.compute((c) => {
                c.cleanup(() => log.push("k"));
                return 1;
            });
            e = c.effect((c) => c.cleanup(() => log.push("e")));
            a = c.action((c) => c.cleanup(() => log.push("a")));
            c.cleanup(() => log.push("r"));
        });
        for (const n of [k, e, a]) {
            n.dispose();
            n.dispose();
            n.dispose(true);
        }
        r.dispose();
        r.dispose(true);
        r.dispose();
        expect(log).toEqual(["k", "e", "a", "r"]);
    });

    test("dispose(true) of nodes without shields behaves as dispose(), for computes, tasks and actions too", () => {
        const log = [];
        const s = signal(0);
        let k, t, a;
        root((c) => {
            k = c.compute((c) => {
                c.cleanup(() => log.push("k"));
                return c.val(s);
            });
            t = c.task(async (c) => {
                c.cleanup(() => log.push("t"));
                return c.val(s);
            });
            a = c.action((c) => {
                c.val(s);
                c.cleanup(() => log.push("a"));
            });
        });
        k.dispose(true);
        t.dispose(true);
        a.dispose(true);
        expect(log).toEqual(["k", "t", "a"]);
        expect([k.is(DISPOSED), t.is(DISPOSED), a.is(DISPOSED)]).toEqual([true, true, true]);
    });
});

describe("creating nodes in teardowns and handlers", () => {
    /** docs/1.0-api.md section 2: on a disposed node, creating a child
     *  throws. Every other cleanup still runs, and the caller gets every
     *  error (README, What the caller gets). */
    test("each kind created from the root's own cleanups during its disposal throws; dispose() throws them all", () => {
        const log = [];
        const kinds = ["compute", "task", "effect", "spawn", "action"];
        const r = root((c) => {
            for (const k of kinds) {
                c.cleanup(() => {
                    log.push(k);
                    c[k](() => log.push("ran " + k));
                });
            }
        });
        const err = catchOf(() => r.dispose());
        expect(log).toEqual(["action", "spawn", "effect", "task", "compute"]);
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err).map(said)).toEqual([ILLEGAL, ILLEGAL, ILLEGAL, ILLEGAL, ILLEGAL]);
    });

    test("a finalizer of a spawn interrupted by dispose that creates a child: it throws, the child never runs", () => {
        const log = [];
        const r = root((c) => {
            c.spawn(async (c) => {
                c.finalize(() => {
                    c.effect(() => log.push("ran"));
                });
                c.cleanup(() => log.push("clean"));
                await c.suspend(new Promise(() => {}));
            });
        });
        const err = catchOf(() => r.dispose());
        expect(log).toEqual(["clean"]);
        expect(said(err)).toBe(ILLEGAL);
    });

    /** A child created in an owner's own recover handler, during the
     *  run it handles, belongs to that run: the next re-run tears it down. */
    test("a child created in an effect's own recover handler belongs to the failed run, and goes with the next re-run", () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(s);
                c.recover(() => {
                    c.effect((c) => {
                        log.push("hchild" + v);
                        c.cleanup(() => log.push("hclean" + v));
                    });
                });
                log.push("run" + v);
                if (v === 1) {
                    throw "x";
                }
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual(["run0", "run1", "hchild1", "hclean1", "run2"]);
    });

    test("a child created in a finalizer of a completed sync run belongs to that run, and goes with the next re-run", () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(s);
                c.finalize(() => {
                    c.effect((c) => {
                        log.push("fchild" + v);
                        c.cleanup(() => log.push("fclean" + v));
                    });
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["fchild0", "fclean0", "fchild1"]);
    });

    /** README, What the caller gets / Recovery: a handler that throws
     *  passes what it throws on. Its creation on the disposed root throws. */
    test("a root's handler that creates a child while the root is being disposed: the creation error reaches the caller", () => {
        const log = [];
        const r = root((c) => {
            c.recover((e) => {
                log.push("h:" + e.error);
                c.effect(() => log.push("created"));
            });
            c.cleanup(() => {
                throw "rc";
            });
        });
        const err = catchOf(() => r.dispose());
        expect(log).toEqual(["h:rc"]);
        expect(said(err)).toBe(ILLEGAL);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("an effect created on the global c inside another effect's run is not owned: it outlives that effect's re-runs and disposal", () => {
        const s = signal(0);
        const log = [];
        let outer;
        let inner = null;
        const makeGlobal = () =>
            c.effect((cc) => {
                log.push("g" + cc.val(s));
            });
        root((c0) => {
            outer = c0.effect((c1) => {
                c1.val(s);
                if (inner === null) {
                    inner = makeGlobal();
                }
            });
        });
        s.set(1);
        outer.dispose();
        s.set(2);
        expect(log).toEqual(["g0", "g1", "g2"]);
        expect(inner.is(DISPOSED)).toBe(false);
        inner.dispose();
    });

    test("an effect created through the root's kept context inside another effect's run belongs to the root", () => {
        const s = signal(0);
        const log = [];
        let keep;
        let made = null;
        const r = root((c) => {
            keep = c;
            c.effect((c) => {
                if (c.val(s) === 1 && made === null) {
                    made = keep.effect((c) => {
                        log.push("made" + c.val(s));
                        c.cleanup(() => log.push("made-clean"));
                    });
                }
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual(["made1", "made-clean", "made2"]);
        r.dispose();
        expect(log).toEqual(["made1", "made-clean", "made2", "made-clean"]);
        expect(made.is(DISPOSED)).toBe(true);
    });

    test("a child created through a queued sibling's kept context mid-pass runs at creation, then goes with that sibling's re-run", () => {
        const s = signal(0);
        const log = [];
        let keepB;
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    keepB.effect((c) => {
                        log.push("child");
                        c.cleanup(() => log.push("child-clean"));
                    });
                }
            });
            c.effect((c) => {
                keepB = c;
                log.push("b" + c.val(s));
            });
        });
        s.set(1);
        expect(log).toEqual(["b0", "child", "child-clean", "b1"]);
    });
});

describe("registrations a teardown makes", () => {
    /** README, c.finalize(): finalizers run at the end of an activation; a
     *  child or cleanup a re-run's cleanup creates belongs to the next run. */
    test("a finalizer registered by a cleanup during a re-run belongs to the next run", () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(s);
                log.push("run" + v);
                c.cleanup(() => {
                    c.finalize(() => log.push("fin-from-clean" + v));
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["run0", "run1", "fin-from-clean0"]);
    });

    test("a cleanup registered by a finalizer of a completed run belongs to that run: it runs at the next teardown", () => {
        const s = signal(0);
        const log = [];
        const r = root((c) => {
            c.effect((c) => {
                const v = c.val(s);
                c.finalize(() => c.cleanup(() => log.push("clean" + v)));
                log.push("run" + v);
            });
        });
        s.set(1);
        r.dispose();
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
    });
});

describe("teardown errors leave anod as one Defect", () => {
    /** README, c.cleanup(): on a re-run the first error goes to the run's
     *  handlers; handled, the node re-runs, and the caller gets the rest. */
    test("on a re-run a child's and the owner's cleanups throw: the handler takes the first, the write throws the second, the owner re-runs", () => {
        const s = signal(0);
        const log = [];
        let e1;
        root((c) => {
            e1 = c.effect((c) => {
                const v = c.val(s);
                c.recover((e) => log.push("own:" + e.error));
                log.push("run" + v);
                c.effect((c) => c.cleanup(() => {
                    if (v === 0) {
                        throw "child";
                    }
                }));
                c.cleanup(() => {
                    if (v === 0) {
                        throw "own";
                    }
                });
            });
        });
        const err = catchOf(() => s.set(1));
        expect(log).toEqual(["run0", "own:child", "run1"]);
        expect(err.error).toBe("own");
        expect(err.inner).toBe(null);
        expect(e1.is(DISPOSED)).toBe(false);
    });

    /** Decided 2026-11-22: a compute doesn't know its owner. README,
     *  c.cleanup(): disposed with its owner, its cleanup's error goes to
     *  the owner's handlers; disposed on its own, dispose() throws it. */
    test("a compute disposed directly whose cleanup throws: dispose() throws it, its owner's handler is not asked", () => {
        const errs = [];
        let k;
        const r = root((c) => {
            c.recover((e) => errs.push(e.error));
            k = c.compute((c) => {
                c.cleanup(() => {
                    throw "kc";
                });
                return 1;
            });
        });
        const err = catchOf(() => k.dispose());
        expect(err.error).toBe("kc");
        expect(errs).toEqual([]);
        expect(r.is(DISPOSED)).toBe(false);
    });

    /** For contrast with the test above: through its root, it is handled. */
    test("the same compute disposed with its root: the root's handler takes its cleanup's error", () => {
        const errs = [];
        const r = root((c) => {
            c.recover((e) => errs.push(e.error));
            c.compute((c) => {
                c.cleanup(() => {
                    throw "kc";
                });
                return 1;
            });
        });
        expect(catchOf(() => r.dispose())).toBe(null);
        expect(errs).toEqual(["kc"]);
    });

    test("a cleanup that disposes another root whose cleanup throws: dispose() throws both, in the order the teardowns ended", () => {
        let r2;
        const r1 = root((c) => {
            c.cleanup(() => {
                r2.dispose();
                throw "r1";
            });
        });
        r2 = root((c) => {
            c.cleanup(() => {
                throw "r2";
            });
        });
        const err = catchOf(() => r1.dispose());
        expect(errorsOf(err)).toEqual(["r1", "r2"]);
        expect(r2.is(DISPOSED)).toBe(true);
    });

    test("after a dispose() that throws, the engine is idle: a new root and writes work", () => {
        const r = root((c) => {
            c.cleanup(() => {
                throw "x";
            });
        });
        expect(catchOf(() => r.dispose())).not.toBe(null);
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => log.push(c.val(s)));
        });
        s.set(1);
        expect(log).toEqual([0, 1]);
    });
});

describe("c.fatal() and the trees it ends", () => {
    /** README, Fatal errors: no handler is asked about errors the teardown
     *  throws: the caller gets them after the FATAL. */
    test("a fatal tree whose cleanups throw: FATAL first, the cleanup errors in inner, no handler asked", () => {
        const s = signal(0);
        const errs = [];
        let dead = false;
        let err = null;
        root((c) => {
            c.recover((e) => errs.push(e.error));
            c.cleanup(() => {
                if (dead) {
                    throw "rc";
                }
            });
            c.effect((c) => {
                c.cleanup(() => {
                    if (dead) {
                        throw "ec";
                    }
                });
                if (c.val(s) === 1) {
                    dead = true;
                    c.fatal("F");
                }
            });
        });
        err = catchOf(() => s.set(1));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["F", "ec", "rc"]);
        expect(err.inner.map((e) => e.type)).toEqual([PANIC, PANIC]);
        expect(errs).toEqual([]);
    });

    test("two trees each call c.fatal() in one flush: one FATAL Defect, the first in front, both torn down", () => {
        const s = signal(0);
        const log = [];
        const r1 = root((c) => {
            c.cleanup(() => log.push("r1"));
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.fatal("F1");
                }
            });
        });
        const r2 = root((c) => {
            c.cleanup(() => log.push("r2"));
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.fatal("F2");
                }
            });
        });
        const err = catchOf(() => s.set(1));
        expect(err.type).toBe(FATAL);
        expect(errorsOf(err)).toEqual(["F1", "F2"]);
        expect(err.inner[0].type).toBe(FATAL);
        expect(log).toEqual(["r1", "r2"]);
        expect(r1.is(DISPOSED) && r2.is(DISPOSED)).toBe(true);
    });

    /** README, Fatal errors: other trees are left alone. A root made in an
     *  effect is its own tree. */
    test("c.fatal() in a root nested in an effect ends only the nested root", () => {
        const s = signal(0);
        const log = [];
        let outer;
        let inner = null;
        root((c) => {
            outer = c.effect((c) => {
                log.push("outer" + c.val(s));
                if (inner === null) {
                    inner = root((c) => {
                        c.effect((c) => {
                            if (c.val(s) === 1) {
                                c.fatal("IF");
                            }
                        });
                    });
                }
            });
        });
        const err = catchOf(() => s.set(1));
        expect(isFatal(err)).toBe(true);
        expect(inner.is(DISPOSED)).toBe(true);
        expect(outer.is(DISPOSED)).toBe(false);
        s.set(2);
        expect(log).toEqual(["outer0", "outer1", "outer2"]);
    });

    /** README, Fatal errors: the tree of an effect made on the global c is
     *  that effect; other unowned effects live on. */
    test("c.fatal() under an effect on the global c ends that effect's tree only", () => {
        const s = signal(0);
        const log = [];
        const e1 = c.effect((c) => {
            c.cleanup(() => log.push("e1c"));
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.fatal("U");
                }
            });
        });
        const e2 = c.effect((c) => {
            log.push("e2:" + c.val(s));
        });
        const err = catchOf(() => s.set(1));
        expect(isFatal(err)).toBe(true);
        expect(e1.is(DISPOSED)).toBe(true);
        expect(e2.is(DISPOSED)).toBe(false);
        expect(log).toEqual(["e2:0", "e2:1", "e1c"]);
        e2.dispose();
    });

    /** README, Recovery: c.fatal(err) in a handler escalates it. */
    test("c.fatal() in an effect's own recover handler: the root's handler is not asked, the tree goes", () => {
        const s = signal(0);
        const log = [];
        let r;
        r = root((c) => {
            c.recover(() => log.push("root-handler"));
            c.effect((c) => {
                c.recover((e) => {
                    log.push("own");
                    c.fatal("esc:" + e.error);
                });
                if (c.val(s) === 1) {
                    throw "boom";
                }
            });
        });
        const err = catchOf(() => s.set(1));
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("esc:boom");
        expect(log).toEqual(["own"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() in a finalizer of a completed run ends the tree", () => {
        const s = signal(0);
        const log = [];
        const r = root((c) => {
            c.cleanup(() => log.push("rc"));
            c.effect((c) => {
                const v = c.val(s);
                c.finalize(() => {
                    log.push("fin" + v);
                    if (v === 1) {
                        c.fatal("FF");
                    }
                });
            });
        });
        const err = catchOf(() => s.set(1));
        expect(err.type).toBe(FATAL);
        expect(log).toEqual(["fin0", "fin1", "rc"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    /** README, Fatal errors: at idle, the caller of c.fatal() gets it. */
    test("c.fatal() through a root's kept context at idle: the tree goes, the call throws the FATAL", () => {
        const s = signal(0);
        const log = [];
        let keep;
        const r = root((c) => {
            keep = c;
            c.cleanup(() => log.push("rc"));
            c.effect((c) => {
                log.push("e" + c.val(s));
                c.cleanup(() => log.push("ec"));
            });
        });
        const err = catchOf(() => keep.fatal("late"));
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("late");
        expect(err.inner).toBe(null);
        s.set(1);
        expect(log).toEqual(["e0", "ec", "rc"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() caught inside a batch: the batch still throws the FATAL, and its later writes reach nothing in the tree", () => {
        const s = signal(0);
        const log = [];
        let keep;
        const r = root((c) => {
            keep = c;
            c.effect((c) => log.push("e" + c.val(s)));
        });
        const err = catchOf(() =>
            batch(() => {
                try {
                    keep.fatal("B");
                } catch (x) {
                    log.push("caught");
                }
                s.set(1);
            })
        );
        expect(err.type).toBe(FATAL);
        expect(log).toEqual(["e0", "caught"]);
        expect(r.is(DISPOSED)).toBe(true);
        s.set(2);
        expect(log).toEqual(["e0", "caught"]);
    });

    test("c.fatal() in a root fn at idle: children torn down first, the root's cleanup last, root() throws it", () => {
        const log = [];
        const err = catchOf(() =>
            root((c) => {
                c.cleanup(() => log.push("rc"));
                c.effect((c) => c.cleanup(() => log.push("ec")));
                c.fatal("RF");
                log.push("after");
            })
        );
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("RF");
        expect(log).toEqual(["ec", "rc"]);
    });

    test("c.fatal() from a cleanup during a re-run: the re-run never happens, the tree goes, the write throws the FATAL", () => {
        const s = signal(0);
        const log = [];
        const r = root((c) => {
            c.cleanup(() => log.push("rc"));
            c.effect((c) => {
                const v = c.val(s);
                log.push("run" + v);
                c.cleanup(() => {
                    log.push("clean" + v);
                    if (v === 0) {
                        c.fatal("CF");
                    }
                });
            });
        });
        const err = catchOf(() => s.set(1));
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("CF");
        expect(log).toEqual(["run0", "clean0", "rc"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    /** README, Fatal errors: it ends the tree wherever it is called from,
     *  a compute that closed over an owner's c included; at idle the
     *  caller gets the FATAL. */
    test("c.fatal() of the root from a compute pulled by get() at idle: get() throws the FATAL, the tree goes", () => {
        const log = [];
        let k;
        const r = root((c) => {
            const rc = c;
            c.cleanup(() => log.push("rc"));
            k = c.compute(() => {
                rc.fatal("KF");
                return 1;
            }, void 0, DEFER);
        });
        const err = catchOf(() => k.get());
        expect(err.type).toBe(FATAL);
        expect(err.error).toBe("KF");
        expect(log).toEqual(["rc"]);
        expect(r.is(DISPOSED) && k.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() through a disposed effect's kept context throws the FATAL and runs nothing again", () => {
        const log = [];
        let keep;
        const e1 = c.effect((c) => {
            keep = c;
            c.cleanup(() => log.push("clean"));
        });
        e1.dispose();
        const err = catchOf(() => keep.fatal("dead"));
        expect(isFatal(err)).toBe(true);
        expect(log).toEqual(["clean"]);
    });
});

describe("shields, nested and forced", () => {
    test("c.shield() twice in one activation counts once: the owner's disposal waits for that activation only", async () => {
        const d = deferred();
        const log = [];
        const r = root((c) => {
            c.cleanup(() => log.push("rc"));
            c.spawn(async (c) => {
                c.shield();
                c.shield();
                await c.suspend(d.promise);
                c.shield();
                log.push("done");
            });
        });
        r.dispose();
        expect(r.is(DISPOSED)).toBe(false);
        d.resolve();
        await settle();
        expect(log).toEqual(["done", "rc"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("a sync effect that shields twice does not hold its owner past its run", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                log.push("owner" + c.val(t));
                c.effect((c) => {
                    c.shield();
                    c.shield();
                    log.push("child" + c.val(s));
                });
            });
        });
        s.set(1);
        t.set(1);
        expect(log).toEqual(["owner0", "child0", "child1", "owner1", "child1"]);
    });

    /** README, c.shield(): dispose(true) ends every shield under the node,
     *  and the teardown runs in order: abort, finalizers, children,
     *  cleanups, at each level. */
    test("dispose(true) of a root with nested shields mid-await: abort, finalize, children, cleanups at each level, once", async () => {
        const log = [];
        const r = root((c) => {
            c.cleanup(() => log.push("root-clean"));
            c.spawn(async (c) => {
                c.shield();
                c.controller().signal.addEventListener("abort", () => log.push("A-abort"));
                c.finalize(() => log.push("A-fin"));
                c.cleanup(() => log.push("A-clean"));
                c.spawn(async (c) => {
                    c.shield();
                    c.controller().signal.addEventListener("abort", () => log.push("B-abort"));
                    c.finalize(() => log.push("B-fin"));
                    c.cleanup(() => log.push("B-clean"));
                    await c.suspend(new Promise(() => {}));
                    log.push("B-cont");
                });
                await c.suspend(new Promise(() => {}));
                log.push("A-cont");
            });
        });
        r.dispose();
        expect(log).toEqual([]);
        r.dispose(true);
        expect(log).toEqual(["A-abort", "A-fin", "B-abort", "B-fin", "B-clean", "A-clean", "root-clean"]);
        expect(r.is(DISPOSED)).toBe(true);
        await settle();
        expect(log.length).toBe(7);
    });

    test("dispose(true) of a node with a shielded child mid-await, from a recover handler during a flush: applied after the flush", async () => {
        const s = signal(0);
        const log = [];
        let mid;
        root((c) => {
            c.recover(() => {
                mid.dispose(true);
                log.push("asked " + mid.is(DISPOSED));
            });
            mid = c.effect((c) => {
                c.cleanup(() => log.push("mid-clean"));
                c.spawn(async (c) => {
                    c.shield();
                    c.cleanup(() => log.push("child-clean"));
                    await c.suspend(new Promise(() => {}));
                });
            });
            c.effect((c) => {
                if (c.val(s) === 1) {
                    throw "x";
                }
            });
        });
        s.set(1);
        expect(log).toEqual(["asked false", "child-clean", "mid-clean"]);
        expect(mid.is(DISPOSED)).toBe(true);
        await settle();
    });

    /** README, c.shield(): a shielded node's own handler that takes its
     *  failure keeps it alive; a disposal it asks for waits for the
     *  activation to end, which the failure ends. */
    test("a shielded spawn's own handler disposes it on failure: one teardown, and its root is not held after", async () => {
        const d = deferred();
        const log = [];
        let sp;
        const r = root((c) => {
            c.cleanup(() => log.push("rc"));
            sp = c.spawn(async (c) => {
                c.shield();
                c.recover((e) => {
                    log.push("own:" + e.error);
                    sp.dispose();
                });
                c.cleanup(() => log.push("sp-clean"));
                await c.suspend(d.promise);
            });
        });
        d.reject("nope");
        await settle();
        expect(log).toEqual(["own:nope", "sp-clean"]);
        expect(sp.is(DISPOSED)).toBe(true);
        r.dispose();
        expect(log).toEqual(["own:nope", "sp-clean", "rc"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("a sync shielded effect that creates a shielded spawn: the root's disposal waits for the spawn alone", async () => {
        const d = deferred();
        const log = [];
        const r = root((c) => {
            c.cleanup(() => log.push("rc"));
            c.effect((c) => {
                c.shield();
                c.cleanup(() => log.push("eff-clean"));
                c.spawn(async (c) => {
                    c.shield();
                    await c.suspend(d.promise);
                    log.push("spawn-done");
                });
            });
        });
        r.dispose();
        expect(r.is(DISPOSED)).toBe(false);
        d.resolve();
        await settle();
        expect(log).toEqual(["spawn-done", "eff-clean", "rc"]);
    });

    test("dispose(true) of a root from its own cleanup during a plain teardown is a no-op", () => {
        const log = [];
        let r;
        r = root((c) => {
            c.effect((c) => c.cleanup(() => log.push("e")));
            c.cleanup(() => {
                r.dispose(true);
                log.push("r");
            });
        });
        r.dispose();
        expect(log).toEqual(["e", "r"]);
    });
});

describe("held teardowns batch their cleanups' writes", () => {
    /** test/temp5: writes made by cleanups of a held teardown flush once it
     *  has finished; src/internal.js dispose(): "writes and disposes made
     *  by cleanups join the same transaction and flush once the whole
     *  subtree is disposed". */
    test("a shielded spawn that disposes its root: the cleanups' writes reach an outside reader once, after the teardown", async () => {
        const w = signal(0);
        const log = [];
        let r;
        root((c) => {
            c.effect((c) => {
                const v = c.val(w);
                if (v !== 0) {
                    log.push("outside" + v);
                }
            });
        });
        r = root((c) => {
            c.cleanup(() => log.push("root-last"));
            c.cleanup(() => {
                w.set(1);
                log.push("root-write");
            });
            c.spawn(async (c) => {
                c.shield();
                c.cleanup(() => {
                    w.set(2);
                    log.push("sp-write");
                });
                await c.suspend(tick());
                r.dispose();
            });
        });
        await settle();
        expect(log).toEqual(["sp-write", "root-write", "root-last", "outside1"]);
    });

    /** FIXED 2026-11-21, was BUG: a teardown released by the end of a guarded step runs at idle
     *  outside any transaction, so each cleanup's write flushes at once,
     *  mid-teardown: the outside reader runs once per write, before the
     *  later cleanups. docs/1.0-api.md section 2: the guard holds its effect
     *  for one step "as a shield"; with c.shield() the writes wait (test
     *  above). Root cause: src/internal.js:6639, holdStep's release reaction
     *  calls releaseHold(effect) at idle without transact(), and
     *  unshield → replay → disposeHeld → teardown runs node._dispose() with
     *  IDLE true. Wrapping the release in transact() at idle fixes it (checked
     *  on a scratch copy). Same root cause as test/temp6/errors.test.js:1107
     *  (the teardown's error is collected with no flush to throw it). */
    test("an unshielded spawn's step that disposes its root: the cleanups' writes reach an outside reader once, after the teardown", async () => {
        const w = signal(0);
        const log = [];
        let r;
        root((c) => {
            c.effect((c) => {
                const v = c.val(w);
                if (v !== 0) {
                    log.push("outside" + v);
                }
            });
        });
        r = root((c) => {
            c.cleanup(() => log.push("root-last"));
            c.cleanup(() => {
                w.set(1);
                log.push("root-write");
            });
            c.spawn(async (c) => {
                c.cleanup(() => {
                    w.set(2);
                    log.push("sp-write");
                });
                await c.suspend(tick());
                r.dispose();
                log.push("step " + r.is(DISPOSED));
            });
        });
        await settle();
        expect(log).toEqual(["step false", "sp-write", "root-write", "root-last", "outside1"]);
    });
});

describe("async children", () => {
    test("an action created by a spawn after an await is torn down by the spawn's re-run", async () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.spawn(async (c) => {
                const v = c.val(s);
                await c.suspend(tick());
                c.action(() => {
                    log.push("act" + v);
                    c.cleanup(() => log.push("actc" + v));
                });
            });
        });
        await settle();
        s.set(1);
        await settle();
        expect(log).toEqual(["act0", "actc0", "act1"]);
    });

    test("a root created in a spawn's continuation outlives the spawn's disposal", async () => {
        const log = [];
        let inner = null;
        const r = root((c) => {
            c.spawn(async (c) => {
                await c.suspend(tick());
                inner = root((c) => c.cleanup(() => log.push("inner-clean")));
            });
        });
        await settle();
        r.dispose();
        expect(inner.is(DISPOSED)).toBe(false);
        inner.dispose();
        expect(log).toEqual(["inner-clean"]);
    });

    test("a task that disposes itself in its re-run before its await: it never settles, each cleanup runs once", async () => {
        const s = signal(0);
        const d = deferred();
        const log = [];
        let t;
        root((c) => {
            t = c.task(async (c) => {
                const v = c.val(s);
                c.cleanup(() => log.push("clean" + v));
                if (v === 1) {
                    t.dispose();
                    log.push("asked " + t.is(DISPOSED));
                }
                const r = await c.suspend(d.promise);
                log.push("cont" + v);
                return r;
            }, void 0, EAGER);
        });
        s.set(1);
        expect(t.is(DISPOSED)).toBe(true);
        d.resolve(1);
        await settle();
        expect(log).toEqual(["clean0", "asked false", "clean1"]);
    });

    test("a task that disposes itself from its continuation: its return value is dropped and it reads as disposed", async () => {
        const d = deferred();
        const log = [];
        let t;
        root((c) => {
            t = c.task(async (c) => {
                const v = await c.suspend(d.promise);
                t.dispose();
                log.push("after-dispose " + t.is(DISPOSED));
                return v * 10;
            }, 0);
        });
        d.resolve(4);
        await settle();
        expect(log).toEqual(["after-dispose true"]);
        expect(t.is(DISPOSED)).toBe(true);
        expect(t.is(LOADING)).toBe(false);
        expect(() => t.get()).toThrow();
    });

    /** README, Stale activation safety: a node that has been disposed never
     *  resumes, whatever it waits on; when a task is disposed, its waiters
     *  elsewhere are rejected with a PANIC. */
    test("a spawn in another root awaiting a task in flight that is then disposed: rejected with a PANIC, its handler takes it", async () => {
        const log = [];
        let t;
        root((c) => {
            t = c.task(async (c) => await c.suspend(new Promise(() => {})));
        });
        root((c) => {
            c.spawn(async (c) => {
                c.recover((e) => log.push("rec:" + e.type));
                await c.suspend(t);
                log.push("resumed");
            });
        });
        t.dispose();
        await settle();
        expect(log).toEqual(["rec:" + PANIC]);
    });

    test("a spawn re-run while its child spawn is in flight: the child's controller aborts before the parent's cleanup", async () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.spawn(async (c) => {
                const v = c.val(s);
                c.cleanup(() => log.push("parent-clean" + v));
                c.spawn(async (c) => {
                    c.controller().signal.addEventListener("abort", () => log.push("child-abort" + v));
                    c.cleanup(() => log.push("child-clean" + v));
                    await c.suspend(new Promise(() => {}));
                });
                await c.suspend(new Promise(() => {}));
            });
        });
        s.set(1);
        expect(log).toEqual(["child-abort0", "child-clean0", "parent-clean0"]);
    });
});

describe("engine health with many nodes", () => {
    test("10k children of every kind under one root: one write runs each effect and action once, dispose runs every cleanup", () => {
        const s = signal(0);
        let runs = 0;
        let cleans = 0;
        const r = root((c) => {
            for (let i = 0; i < 10000; i++) {
                if (i % 3 === 0) {
                    c.effect((c) => {
                        c.val(s);
                        runs++;
                        c.cleanup(() => cleans++);
                    });
                } else if (i % 3 === 1) {
                    c.action((c) => {
                        c.val(s);
                        runs++;
                        c.cleanup(() => cleans++);
                    });
                } else {
                    c.compute((c) => {
                        runs++;
                        c.cleanup(() => cleans++);
                        return c.val(s);
                    });
                }
            }
        });
        expect(runs).toBe(10000);
        s.set(1);
        expect(runs).toBe(10000 + 6667);
        expect(cleans).toBe(6667);
        r.dispose();
        expect(cleans).toBe(6667 + 10000);
    });

    test("a 1000-deep chain of nested effects re-runs and disposes without overflowing", () => {
        const s = signal(0);
        let cleans = 0;
        let runs = 0;
        const build = (c, d) => {
            c.effect((c) => {
                c.val(s);
                runs++;
                c.cleanup(() => cleans++);
                if (d < 1000) {
                    build(c, d + 1);
                }
            });
        };
        const r = root((c) => build(c, 1));
        s.set(1);
        expect(runs).toBe(2000);
        r.dispose();
        expect(cleans).toBe(2000);
    });

});

describeSrc("subscriptions and owner lists after disposal", () => {
    const subs = (s) => (s._sub1 !== null ? 1 : 0) + (s._subs !== null ? s._subs.length / 2 : 0);

    test("a disposed 10k-node root leaves its signal with no subscriber", () => {
        const s = isignal(0);
        const r = iroot((c) => {
            for (let i = 0; i < 10000; i++) {
                if (i % 3 === 0) {
                    c.effect((c) => c.val(s));
                } else if (i % 3 === 1) {
                    c.action((c) => c.val(s));
                } else {
                    c.compute((c) => c.val(s));
                }
            }
        });
        expect(subs(s)).toBe(10000);
        r.dispose();
        expect(subs(s)).toBe(0);
    });

    test("an owner re-run 1000 times that makes a compute, an action and an effect each run keeps three subscriptions", () => {
        const s = isignal(0);
        const t = isignal(0);
        let owner;
        iroot((c) => {
            owner = c.effect((c) => {
                c.val(t);
                c.compute((c) => c.val(s));
                c.action((c) => c.val(s));
                c.effect((c) => c.val(s));
            });
        });
        for (let i = 1; i <= 1000; i++) {
            t.set(i);
        }
        expect(subs(s)).toBe(3);
        expect(s._subs === null || s._subs.length <= 4).toBe(true);
        expect(owner._owned.length).toBe(3);
    });

    test("actions and effects disposed one by one are purged from their root's list", () => {
        const s = isignal(0);
        const list = [];
        const r = iroot((c) => {
            for (let i = 0; i < 50; i++) {
                list.push(c.action((c) => c.val(s)), c.effect((c) => c.val(s)));
            }
        });
        for (const n of list) {
            n.dispose();
        }
        expect(r._owned.length).toBe(0);
        expect(subs(s)).toBe(0);
    });

    test("an action that fails on re-run leaves no subscription behind", () => {
        const s = isignal(0);
        const u = isignal(0);
        iroot((c) => {
            c.recover(() => {});
            c.action((c) => {
                c.val(s);
                if (c.val(u) === 1) {
                    throw "x";
                }
            });
        });
        u.set(1);
        expect(subs(s)).toBe(0);
        expect(subs(u)).toBe(0);
    });

    test("an unowned effect and action on the global c leave no subscription once disposed", () => {
        const s = isignal(0);
        const e = ic.effect((c) => c.val(s));
        const a = ic.action((c) => c.val(s));
        const k = ic.compute((c) => c.val(s));
        expect(subs(s)).toBe(3);
        e.dispose();
        a.dispose();
        k.dispose();
        expect(subs(s)).toBe(0);
    });

    test("a held root's nodes are unlinked while it waits, and stay so after the teardown", async () => {
        const s = isignal(0);
        const d = deferred();
        const r = iroot((c) => {
            c.effect((c) => c.val(s));
            c.action((c) => c.val(s));
            c.spawn(async (c) => {
                c.shield();
                c.val(s);
                await c.suspend(d.promise);
            });
        });
        expect(subs(s)).toBe(3);
        r.dispose();
        expect(subs(s)).toBe(0);
        d.resolve();
        await settle();
        expect(r.is(DISPOSED)).toBe(true);
        expect(subs(s)).toBe(0);
    });
});

describe("collection after disposal", () => {
    test("children replaced by an owner's re-runs are collected while a signal they read lives", async () => {
        const s = signal(0);
        const t = signal(0);
        const refs = [];
        root((c) => {
            c.effect((c) => {
                c.val(t);
                refs.push(new WeakRef(c.compute((c) => c.val(s))));
                refs.push(new WeakRef(c.action((c) => {
                    c.val(s);
                    c.cleanup(() => {});
                })));
                refs.push(new WeakRef(c.effect((c) => c.val(s))));
            });
        });
        for (let i = 1; i <= 5; i++) {
            t.set(i);
        }
        const old = refs.slice(0, refs.length - 3);
        await expectCollected(old);
        expect(old.every((r) => r.deref() === void 0)).toBe(true);
        s.set(1);
    });

    test("a root disposed while a shielded spawn waits, released afterwards, is collected with its subtree", async () => {
        const s = signal(0);
        let refs = [];
        let d = deferred();
        (() => {
            const r = root((c) => {
                refs.push(new WeakRef(c.action((c) => c.val(s))));
                refs.push(new WeakRef(c.spawn(async (c) => {
                    c.shield();
                    c.val(s);
                    await c.suspend(d.promise);
                })));
            });
            refs.push(new WeakRef(r));
            r.dispose();
        })();
        d.resolve();
        d = null;
        await settle();
        await expectCollected(refs);
        expect(refs.every((r) => r.deref() === void 0)).toBe(true);
        s.set(1);
    });

    test("an action that failed and was disposed is collected while its signal lives", async () => {
        const s = signal(0);
        let ref;
        root((c) => {
            c.recover(() => {});
            ref = new WeakRef(c.action((c) => {
                c.cleanup(() => {});
                if (c.val(s) === 1) {
                    throw "x";
                }
            }));
        });
        s.set(1);
        await expectCollected([ref]);
        expect(ref.deref()).toBe(void 0);
    });
});

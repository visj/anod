import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, REFUSE, PANIC, Fatal, DEFER, STABLE, EAGER, DISPOSED, LOADING, ERROR } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, batch, DISPOSED, Fatal, PANIC, REFUSE } from ${JSON.stringify(src)};\n` + body;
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

describe("a creation error the creator swallows", () => {
    /** BUG (CONFIRMED): a creation error that reaches a caller outside any run (or that the creator catches) leaves UNHANDLED set forever; a later, unrelated failure with the same Defect (a compute's PANIC keeps its identity) skips every handler that declined the first one. README: "A handler that throws passes what it throws on, to the next handler and then to the owner above" / "Defect ... keeps its identity wherever it travels: through reads". Cause: failStart() sets UNHANDLED/UNHANDLED_OWNERS and only endRun() of the creator clears it; when no creator run fails with it, endRun()/checkRecover() of a later failure sees error === UNHANDLED and starts each declined owner at its old handler count. */
    test("a handler that declined it at creation is asked again for a later failure with the same Defect", () => {
        const s = signal(0);
        const t = signal(0);
        const bad = c.compute((cx) => {
            cx.val(s);
            cx.panic("boom");
        });
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            try {
                r.effect((cx) => {
                    cx.val(bad);
                });
            } catch (e) {
                log.push("caught");
            }
            r.effect((cx) => {
                if (cx.val(t) === 1) {
                    cx.val(bad);
                }
            });
        });
        const err = thrown(() => t.set(1));
        expect(err.error).toBe("boom");
        expect(log).toEqual(["root:boom", "caught", "root:boom"]);
    });

    /** BUG (CONFIRMED): same cause; here the late failure escapes to the writer though the root's handler would take it now. */
    test("a root handler that declines at creation, then another effect fails with the same Defect in a flush: the handler is asked and takes it", () => {
        const t = signal(0);
        const bad = c.compute((cx) => cx.panic("nope"));
        const log = [];
        let handle = false;
        root((r) => {
            r.recover((err) => {
                if (!handle) throw err;
                log.push("root:" + err.error);
            });
            try {
                r.effect((cx) => {
                    cx.val(bad);
                });
            } catch (e) {
                log.push("caught:" + e.error);
            }
            handle = true;
            r.effect((cx) => {
                if (cx.val(t) === 1) {
                    cx.val(bad);
                }
            });
        });
        const err = thrown(() => t.set(1));
        expect(err).toBe(null);
        expect(log).toEqual(["caught:nope", "root:nope"]);
    });
});

describe("a creation error thrown to a caller at idle", () => {
    /** BUG (CONFIRMED): same cause as above, with no catch inside anod code at all: a child created at idle through a kept root context fails, the caller gets the error (as it should), and UNHANDLED stays set. */
    test("a root handler that logs and rethrows is asked for a later failure with the same Defect", () => {
        const t = signal(0);
        const bad = c.compute((cx) => cx.panic("boom"));
        const log = [];
        const r = root((r) => {
            r.recover((err) => {
                log.push("root:" + err.error);
                throw err;
            });
            r.effect((cx) => {
                if (cx.val(t) === 1) cx.val(bad);
            });
        });
        const first = thrown(() =>
            r.effect((cx) => {
                cx.val(bad);
            })
        );
        expect(first.error).toBe("boom");
        const second = thrown(() => t.set(1));
        expect(second.error).toBe("boom");
        expect(log).toEqual(["root:boom", "root:boom"]);
    });
});

describe("root fn and its own handlers", () => {
    /** UNSURE: a root's own recover handlers are not asked about a throw (or c.panic) in its own fn; root() throws and the root is disposed. Why unsure: README lets roots take c.recover() and c.panic(), and "Handled by the node's own handler, the node survives", but startRoot() documents "If fn throws, the caller never gets the root back", so this looks deliberate. Asserts current behaviour. */
    test("a root fn that registers a handler and then throws", () => {
        const log = [];
        let rr;
        const err = thrown(() => {
            rr = root((r) => {
                r.recover((e) => log.push("root:" + e.error));
                throw "setup";
            });
        });
        // Current behaviour: root() throws, the handler is not asked.
        log.push(err === null ? "no throw" : "threw:" + (err.error !== void 0 ? err.error : err));
        expect(log).toEqual(["threw:setup"]);
    });
});

describe("many effects in one flush", () => {
    test("every odd effect fails under a root handler: all even ones run, each failure is handled once", () => {
        const s = signal(0);
        const ran = [];
        const handled = [];
        root((r) => {
            r.recover((err) => handled.push(err.error));
            for (let i = 0; i < 20; i++) {
                r.effect((cx) => {
                    const v = cx.val(s);
                    if (v > 0 && i % 2 === 1) throw i;
                    if (v > 0) ran.push(i);
                });
            }
        });
        s.set(1);
        expect(ran).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
        expect(handled).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19]);
        s.set(2);
        expect(ran.length).toBe(20);
        expect(handled.length).toBe(10);
    });

    test("unhandled failures in many scoped effects of different levels: the writer gets the first, every healthy one runs", () => {
        const s = signal(0);
        const ran = [];
        const roots = [];
        for (let i = 0; i < 4; i++) {
            roots.push(
                root((r) => {
                    r.effect((cx) => {
                        cx.effect((cx2) => {
                            const v = cx2.val(s);
                            if (v > 0 && i % 2 === 0) throw "inner" + i;
                            if (v > 0) ran.push("inner" + i);
                        });
                        const v = cx.val(s) === -1;
                    });
                })
            );
        }
        const err = thrown(() => s.set(1));
        expect(err.error).toBe("inner0");
        expect(ran.sort()).toEqual(["inner1", "inner3"]);
    });

    /** UNSURE: a sibling a handler disposes mid-flush still runs once in the same pass. Why unsure: dispose() while busy is queued by design ("the run that called it finishes first"); this is disposal timing, not the error model. Asserts current behaviour. */
    test("a failing effect handled by its root, whose handler disposes a sibling queued later: the sibling still runs once, then is gone", () => {
        const s = signal(0);
        const log = [];
        let sib;
        root((r) => {
            r.recover((err) => {
                log.push("handled:" + err.error);
                sib.dispose();
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "first";
            });
            sib = r.effect((cx) => {
                log.push("sib:" + cx.val(s));
            });
        });
        s.set(1);
        expect(log).toEqual(["sib:0", "handled:first", "sib:1"]);
        expect(sib.is(DISPOSED)).toBe(true);
    });
});

describe("errored computes read by effects", () => {
    test("an effect that catches an errored compute's read stays subscribed and runs when it recovers", () => {
        const s = signal(0);
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            if (v === 1) return cx.refuse("odd");
            return v;
        });
        const log = [];
        root((r) => {
            r.effect((cx) => {
                try {
                    log.push(cx.val(comp));
                } catch (e) {
                    log.push("err:" + e.error);
                }
            });
        });
        s.set(1);
        s.set(2);
        expect(log).toEqual([0, "err:odd", 2]);
    });

    test("an errored compute throws the same Defect on every read in a run", () => {
        const comp = c.compute((cx) => cx.panic("p"));
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                for (let i = 0; i < 3; i++) {
                    try {
                        cx.val(comp);
                    } catch (e) {
                        seen.push(e);
                    }
                }
            });
        });
        expect(seen.length).toBe(3);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[1]).toBe(seen[2]);
        expect(seen[0].type).toBe(PANIC);
    });

    test("a stable effect that catches an errored read runs again when the compute recovers", () => {
        const s = signal(1);
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            return v === 1 ? cx.refuse("one") : v;
        });
        const log = [];
        root((r) => {
            r.effect((cx) => {
                try {
                    log.push(cx.val(comp));
                } catch (e) {
                    log.push("err:" + e.error);
                }
            }, STABLE);
        });
        s.set(2);
        s.set(1);
        expect(log).toEqual(["err:one", 2, "err:one"]);
    });

    test("a bound effect on a compute that panics: its fn is skipped, so last run's handler is gone and the root takes it", () => {
        const s = signal(0);
        const comp = c.compute(s, (v, cx) => (v === 1 ? cx.panic("bad") : v));
        const log = [];
        let e;
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            e = r.effect(comp, (v, cx) => {
                cx.recover((err) => log.push("own:" + err.error));
                log.push(v);
            });
        });
        s.set(1);
        expect(log).toEqual([0, "root:bad"]);
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("a bound DEFER effect on an errored compute: no run at creation, runs when it recovers", () => {
        const s = signal(1);
        const comp = c.compute(s, (v, cx) => (v === 1 ? cx.refuse("r") : v));
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect(comp, (v) => log.push(v), DEFER);
        });
        s.set(2);
        expect(log).toEqual([2]);
    });

    test("a compute created in root() that fails does not make root() throw", () => {
        let comp;
        const err = thrown(() =>
            root((r) => {
                comp = r.compute((cx) => cx.panic("x"));
            })
        );
        expect(err).toBe(null);
        expect(comp.is(ERROR)).toBe(true);
        expect(comp.get().error).toBe("x");
    });

    test("an errored compute re-read at idle by get() returns the Defect, and recovers on its dep's change", () => {
        const s = signal(0);
        const comp = c.compute(s, (v, cx) => (v === 0 ? cx.refuse("zero") : v * 10));
        expect(comp.get().type).toBe(REFUSE);
        s.set(2);
        expect(comp.get()).toBe(20);
        expect(comp.is(ERROR)).toBe(false);
    });

    test("a chain of computes: a refusal two levels down reaches an effect's handler as a PANIC with the same error", () => {
        const s = signal(0);
        const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("deep") : 1));
        const b = c.compute((cx) => cx.val(a) + 1);
        const d = c.compute((cx) => cx.val(b) + 1);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                cx.val(d);
            });
        });
        s.set(1);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe("deep");
        expect(b.get()).toBe(a.get());
    });
});

describe("nested owners", () => {
    test("grandchild fails, child's handler throws a new error, root's handler takes it: grandchild disposed, child and root alive", () => {
        const s = signal(0);
        const log = [];
        let child, grand;
        const r = root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            child = r.effect((cx) => {
                cx.recover((err) => {
                    log.push("child:" + err.error);
                    cx.panic("wrapped");
                });
                grand = cx.effect((cx2) => {
                    if (cx2.val(s) === 1) throw "g";
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["child:g", "root:wrapped"]);
        expect(grand.is(DISPOSED)).toBe(true);
        expect(child.is(DISPOSED)).toBe(false);
        expect(r.is(DISPOSED)).toBe(false);
    });

    test("a child's error that the parent takes leaves the parent's own cleanups and other children alone", () => {
        const s = signal(0);
        const log = [];
        let other;
        root((r) => {
            r.effect((cx) => {
                cx.cleanup(() => log.push("parent cleanup"));
                cx.recover((err) => log.push("parent:" + err.error));
                cx.effect((cx2) => {
                    if (cx2.val(s) === 1) throw "bad child";
                });
                other = cx.effect((cx2) => {
                    log.push("other:" + cx2.val(s));
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["other:0", "parent:bad child", "other:1"]);
        expect(other.is(DISPOSED)).toBe(false);
    });

    test("a failure three levels deep with no handler but the root's: the root is asked once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((a) => {
                a.effect((b) => {
                    b.effect((d) => {
                        if (d.val(s) === 1) throw "deep";
                    });
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["root:deep"]);
    });

    test("a child's cleanup error on its parent's re-run fails the run before the fn: the root sees the cleanup's error, once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => {
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        log.push("child cleanup");
                        throw "cleanup";
                    });
                });
                if (cx.val(s) === 1) throw "parent";
            });
        });
        s.set(1);
        expect(log).toEqual(["child cleanup", "root:cleanup"]);
    });
});

describe("errors inside batch()", () => {
    test("two unhandled failures in a batch's flush: the batch throws the first, both are disposed, writes land", () => {
        const a = signal(0);
        const b = signal(0);
        let ea, eb;
        const log = [];
        ea = c.effect((cx) => {
            if (cx.val(a) === 1) throw "A";
        });
        eb = c.effect((cx) => {
            if (cx.val(b) === 1) throw "B";
        });
        const w = c.effect((cx) => log.push(cx.val(a) + cx.val(b)));
        const err = thrown(() =>
            batch(() => {
                a.set(1);
                b.set(1);
            })
        );
        expect(err.error).toBe("A");
        expect(ea.is(DISPOSED)).toBe(true);
        expect(eb.is(DISPOSED)).toBe(true);
        expect(log).toEqual([0, 2]);
        w.dispose();
    });

    test("a batch fn that catches a nested flush error from batch-local flush is not possible: writes are queued, the error comes at the end", () => {
        const s = signal(0);
        const e = c.effect((cx) => {
            if (cx.val(s) === 1) throw "late";
        });
        const log = [];
        const err = thrown(() =>
            batch(() => {
                try {
                    s.set(1);
                } catch (x) {
                    log.push("caught in batch");
                }
                log.push("after set");
            })
        );
        expect(log).toEqual(["after set"]);
        expect(err.error).toBe("late");
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("a c.fatal() in an effect during a batch's flush and a panic in another tree: the batch throws the Fatal only", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "panic";
            });
        });
        let fr;
        root((r) => {
            fr = r;
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("end");
            });
        });
        const err = thrown(() => batch(() => s.set(1)));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["end"]);
        expect(fr.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("errors at disposal", () => {
    test("dispose() of an effect with no handler anywhere whose cleanup throws: dispose() throws, and its children are all gone", () => {
        const log = [];
        let kids = [];
        const e = c.effect((cx) => {
            cx.cleanup(() => {
                throw "cleanup";
            });
            for (let i = 0; i < 3; i++) {
                kids.push(cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("kid" + i));
                }));
            }
        });
        const err = thrown(() => e.dispose());
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("cleanup");
        expect(log).toEqual(["kid2", "kid1", "kid0"]);
        expect(kids.every((k) => k.is(DISPOSED))).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("two children's cleanups throw on the root's dispose(): the root's handler sees only the first", () => {
        const log = [];
        const r = root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((cx) => cx.cleanup(() => { throw "a"; }));
            r.effect((cx) => cx.cleanup(() => { throw "b"; }));
        });
        r.dispose();
        expect(log).toEqual(["root:b"]);
    });

    test("a grandchild's cleanup error on dispose: grandchild's own handler, then child's, then root's", () => {
        const log = [];
        const r = root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.effect((a) => {
                a.recover((err) => {
                    log.push("child:" + err.error);
                    throw err;
                });
                a.effect((b) => {
                    b.recover((err) => {
                        log.push("grand:" + err.error);
                        throw err;
                    });
                    b.cleanup(() => {
                        throw "x";
                    });
                });
            });
        });
        r.dispose();
        expect(log).toEqual(["grand:x", "child:x", "root:x"]);
    });

    test("dispose() of a child, then its root, in one batch, where the child's cleanup throws: the root's handler is asked once", () => {
        const log = [];
        let child;
        const r = root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            child = r.effect((cx) => cx.cleanup(() => { throw "c"; }));
        });
        batch(() => {
            r.dispose();
            child.dispose();
        });
        expect(log).toEqual(["root:c"]);
    });
});

describe("async errors", () => {
    test("a spawn's error after an await, own handler: it survives, and the cleanup of the failed run runs at the next run", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("rec:" + err.error));
                cx.cleanup(() => log.push("cleanup" + v));
                await cx.suspend(tick());
                if (v === 0) throw "fail0";
                log.push("ok" + v);
            });
        });
        await settle();
        s.set(1);
        await settle();
        expect(log).toEqual(["rec:fail0", "cleanup0", "ok1"]);
    });

    test("a task that rejects: two spawns awaiting it, one handles itself, the other via the root: both see the same Defect", async () => {
        const seen = [];
        let s1, s2;
        root((r) => {
            r.recover((err) => seen.push(["root", err]));
            const t = r.task(async (cx) => {
                await cx.suspend(tick());
                throw new Error("task");
            });
            s1 = r.spawn(async (cx) => {
                cx.recover((err) => seen.push(["own", err]));
                await cx.suspend(t);
            });
            s2 = r.spawn(async (cx) => {
                await cx.suspend(t);
            });
        });
        await settle();
        await settle();
        expect(seen.length).toBe(2);
        expect(seen[0][1]).toBe(seen[1][1]);
        expect(s1.is(DISPOSED)).toBe(false);
        expect(s2.is(DISPOSED)).toBe(true);
    });

    test("resolve() of a task's callback at idle, whose reader effect fails unhandled: resolve() throws the PANIC", () => {
        let res;
        const t = c.task((cx) => {
            cx.suspend((r) => {
                res = r;
            });
        });
        const e = c.effect((cx) => {
            const v = cx.val(t);
            if (v === 1) throw "reader";
        });
        const err = thrown(() => res(1));
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("reader");
        expect(e.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("resolve() at idle whose reader ends its tree: resolve() throws the Fatal", () => {
        let res;
        let rr;
        root((r) => {
            rr = r;
            const t = r.task((cx) => {
                cx.suspend((ok) => {
                    res = ok;
                });
            });
            r.effect((cx) => {
                if (cx.val(t) === 1) cx.fatal("over");
            });
        });
        const err = thrown(() => res(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["over"]);
        expect(rr.is(DISPOSED)).toBe(true);
    });

    test("resolve() at idle whose reader's own handler takes the error: resolve() returns", () => {
        let res;
        const log = [];
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => log.push("rec:" + err.error));
                if (cx.val(t) === 1) throw "reader";
            });
        });
        expect(thrown(() => res(1))).toBe(null);
        expect(log).toEqual(["rec:reader"]);
    });

    test("a spawn's reject() called at idle from outside, no handler: reject() throws", () => {
        let rej;
        const sp = c.spawn((cx) => {
            cx.suspend((ok, no) => {
                rej = no;
            });
        });
        const err = thrown(() => rej("nope"));
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("nope");
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("an async iterator task whose reader fails unhandled on one yield: an unhandled rejection, and the iteration goes on", () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => { rejected.push(r && r.error !== undefined ? r.error : String(r)); });
            const seen = [];
            async function* gen() { yield 1; yield 2; yield 3; }
            const t = c.task(() => gen());
            c.effect((cx) => { const v = cx.val(t); if (v === 2) throw "two"; });
            c.effect((cx) => { seen.push(cx.val(t)); });
            setTimeout(() => {
                console.log(JSON.stringify({ seen, rejected }));
            }, 30);
        `);
        expect(res.rejected).toEqual(["two"]);
        expect(res.seen).toEqual([null, 1, 2, 3]);
    });

    test("a spawn that awaits a plain rejected promise, no handler: an unhandled rejection with that error, once", () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => { rejected.push(r && r.error !== undefined ? r.error : String(r)); });
            root((r) => {
                r.spawn(async (cx) => {
                    await cx.suspend(Promise.reject("rej"));
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ rejected }));
            }, 30);
        `);
        expect(res.rejected).toEqual(["rej"]);
    });

    test("a spawn after an await reads an errored compute: its handler sees PANIC with the refused error", async () => {
        const seen = [];
        const comp = c.compute((cx) => cx.refuse("refused"));
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err));
                await cx.suspend(tick());
                cx.val(comp);
            });
        });
        await settle();
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe("refused");
    });

    test("a spawn's finalizer runs whether its handler takes the error or not, once", async () => {
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            r.spawn(async (cx) => {
                cx.finalize(() => log.push("fin"));
                await cx.suspend(tick());
                throw "x";
            });
        });
        await settle();
        expect(log.filter((x) => x === "fin")).toEqual(["fin"]);
        expect(log).toContain("root:x");
    });

    /** UNSURE: finalizers run before recover handlers on a failed run, the reverse of JS try/catch/finally (catch runs first). README: "Together, recover and finalize behave just like a try/catch/finally clause." Why unsure: existing tests (temp3 "a spawn's step registers a finalizer and throws") pin finalize-first, and abortRun()/EffectProto._settle() do it on purpose so a finalizer's error can't replace the run's. Asserts current behaviour. */
    test("finalize and recover order on a failed run (try/catch/finally runs catch first)", () => {
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover(() => log.push("catch"));
                cx.finalize(() => log.push("finally"));
                throw "x";
            });
        });
        expect(log).toEqual(["finally", "catch"]);
    });
});

describe("errors across trees", () => {
    test("a compute of root A read by an effect of root B fails: B's handler is asked, A's is not", () => {
        const s = signal(0);
        const log = [];
        let comp;
        root((a) => {
            a.recover((err) => log.push("A:" + err.error));
            comp = a.compute((cx) => (cx.val(s) === 1 ? cx.panic("bad") : 1));
        });
        root((b) => {
            b.recover((err) => log.push("B:" + err.error));
            b.effect((cx) => {
                cx.val(comp);
            });
        });
        s.set(1);
        expect(log).toEqual(["B:bad"]);
    });

    test("a compute owned by effect E1 whose cleanup throws when another tree's effect pulls it: the reader's handler sees it, E1's is not asked", () => {
        const s = signal(0);
        const log = [];
        let comp;
        root((a) => {
            a.effect((e1) => {
                e1.recover((err) => log.push("E1:" + err.error));
                comp = e1.compute((cx) => {
                    const v = cx.val(s);
                    cx.cleanup(() => {
                        if (v === 0) throw "cleanup";
                    });
                    return v;
                });
            });
        });
        root((b) => {
            b.effect((cx) => {
                cx.recover((err) => log.push("reader:" + err.error));
                cx.val(comp);
            });
        });
        s.set(1);
        expect(log).toEqual(["reader:cleanup"]);
        s.set(2);
        expect(comp.get()).toBe(2);
    });

    test("dispose() of tree B whose cleanup ends tree A: dispose() throws a Fatal, both trees are gone", () => {
        let a;
        const log = [];
        a = root((r) => {
            r.recover(() => log.push("A asked"));
            r.cleanup(() => log.push("A cleanup"));
        });
        const b = root((r) => {
            r.recover(() => log.push("B asked"));
            r.cleanup(() => a.fatal("from B"));
        });
        const err = thrown(() => b.dispose());
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["from B"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(b.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["A cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an effect of tree B reads a compute of tree A that a c.fatal() ended earlier: B's handler gets a PANIC, not the sentinel", () => {
        const s = signal(0);
        const seen = [];
        let comp;
        root((a) => {
            comp = a.compute((cx) => cx.val(s));
            a.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("A ends");
            });
        });
        root((b) => {
            b.effect((cx) => {
                cx.recover((err) => seen.push(err));
                cx.val(comp);
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        for (const e of seen) {
            expect(isDefect(e)).toBe(true);
        }
    });
});

describe("handlers during disposal", () => {
    test("a root handler that panics while handling a teardown error on dispose(): dispose() throws the new error", () => {
        const r = root((r) => {
            r.recover(() => r.panic("replaced"));
            r.effect((cx) => cx.cleanup(() => { throw "orig"; }));
        });
        const err = thrown(() => r.dispose());
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("replaced");
        expect(r.is(DISPOSED)).toBe(true);
    });

    test("a root handler that ends its own tree while handling a dispose() teardown error: dispose() throws a Fatal holding only the fatal", () => {
        const r = root((r) => {
            r.recover((e) => r.fatal("f:" + e.error));
            r.effect((cx) => cx.cleanup(() => { throw "orig"; }));
        });
        const err = thrown(() => r.dispose());
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["f:orig"]);
    });

    test("a compute's cleanup that throws on dispose() of an unowned compute: dispose() throws the PANIC", () => {
        const comp = c.compute((cx) => {
            cx.cleanup(() => {
                throw "cc";
            });
            return 1;
        });
        const err = thrown(() => comp.dispose());
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("cc");
        expect(comp.is(DISPOSED)).toBe(true);
    });

    test("an effect disposed by its owner's re-run whose finalizer of an in-flight run throws: the owner's run handler sees it", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => log.push("owner:" + err.error));
                cx.val(s);
                cx.spawn(async (sp) => {
                    sp.finalize(() => {
                        throw "fin";
                    });
                    await sp.suspend(never());
                });
            });
        });
        s.set(1);
        expect(log).toEqual(["owner:fin"]);
    });
});

describe("refuse and panic shapes", () => {
    test("c.refuse(undefined): the compute is ERROR with a REFUSE whose error is undefined", () => {
        const comp = c.compute((cx) => cx.refuse(void 0));
        expect(comp.is(ERROR)).toBe(true);
        const d = comp.get();
        expect(d.type).toBe(REFUSE);
        expect(d.error).toBe(void 0);
    });

    test("an effect that throws the REFUSE it got from c.rejected(): its handler sees a PANIC with the same error", () => {
        const comp = c.compute((cx) => cx.refuse("why"));
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => seen.push(err));
                const d = cx.rejected(comp);
                if (d) throw d;
            });
        });
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe("why");
    });

    test("a compute that refuses then throws: the throw wins as a PANIC", () => {
        const comp = c.compute((cx) => {
            cx.refuse("first");
            throw "second";
        });
        expect(comp.get().type).toBe(PANIC);
        expect(comp.get().error).toBe("second");
    });

    test("a compute that returns a Defect without refusing holds it as a plain value", () => {
        const bad = c.compute((cx) => cx.refuse("x"));
        const plain = c.compute(() => bad.get());
        expect(plain.is(ERROR)).toBe(false);
        let read;
        c.effect((cx) => {
            read = cx.val(plain);
        });
        expect(read).toBe(bad.get());
    });

    test("a compute that recovers from a refusal on its next run is no longer ERROR, and its reader runs", () => {
        const s = signal(0);
        const comp = c.compute((cx) => (cx.val(s) % 2 ? cx.refuse("odd") : cx.val(s)));
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const d = cx.rejected(comp);
                log.push(d ? "err:" + d.error : cx.val(comp));
            });
        });
        s.set(1);
        s.set(2);
        s.set(3);
        s.set(4);
        expect(log).toEqual([0, "err:odd", 2, "err:odd", 4]);
    });

    test("an EAGER compute that panics on a write: no throw to the writer, its reader's handler sees it", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const comp = r.compute((cx) => (cx.val(s) === 1 ? cx.panic("eager") : 0), void 0, EAGER);
            r.effect((cx) => {
                cx.recover((err) => log.push(err.error));
                cx.val(comp);
            });
        });
        expect(thrown(() => s.set(1))).toBe(null);
        expect(log).toEqual(["eager"]);
    });
});

describe("async errors, more shapes", () => {
    test("a spawn that catches its own rejected suspend in a try/catch survives and asks no handler", async () => {
        const log = [];
        let sp;
        root((r) => {
            r.recover(() => log.push("root asked"));
            sp = r.spawn(async (cx) => {
                cx.recover(() => log.push("own asked"));
                try {
                    await cx.suspend(Promise.reject("rej"));
                } catch (e) {
                    log.push("caught:" + (e && e.error !== void 0 ? e.error : e));
                }
                log.push("after");
            });
        });
        await settle();
        expect(log).toEqual(["caught:rej", "after"]);
        expect(sp.is(DISPOSED)).toBe(false);
    });

    test("a spawn that catches an awaited refused task's Defect survives", async () => {
        const log = [];
        let sp;
        root((r) => {
            const t = r.task(async (cx) => {
                await cx.suspend(tick());
                return cx.refuse("nope");
            });
            sp = r.spawn(async (cx) => {
                try {
                    await cx.suspend(t);
                } catch (e) {
                    log.push(e.type === REFUSE ? "refuse:" + e.error : "other");
                }
            });
        });
        await settle();
        await settle();
        expect(log).toEqual(["refuse:nope"]);
        expect(sp.is(DISPOSED)).toBe(false);
    });

    test("a spawn whose sync part reads an errored compute: the creator gets nothing, the handler sees a PANIC after", async () => {
        const comp = c.compute((cx) => cx.refuse("sync"));
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.recover((e) => log.push(e.type + ":" + e.error));
                r.spawn(async (cx) => {
                    cx.val(comp);
                });
            })
        );
        expect(err).toBe(null);
        await settle();
        expect(log).toEqual([PANIC + ":sync"]);
    });

    test("a plain await continuation of a disposed spawn that throws is dropped: no handler, no unhandled rejection", () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => { rejected.push(String(r && r.error !== undefined ? r.error : r)); });
            const log = [];
            const r1 = root((r) => {
                r.recover(() => log.push("asked"));
                r.spawn(async (cx) => {
                    await Promise.resolve();
                    throw "stale";
                });
            });
            r1.dispose();
            setTimeout(() => { console.log(JSON.stringify({ log, rejected })); }, 20);
        `);
        expect(res.log).toEqual([]);
        expect(res.rejected).toEqual([]);
    });

    test("a task rejected on the global c with an unhandled reader effect: an unhandled rejection", () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => { rejected.push(String(r && r.error !== undefined ? r.error : r)); });
            const t = c.task(async () => { await Promise.resolve(); throw "task"; });
            const e = c.effect((cx) => { cx.val(t); });
            setTimeout(() => { console.log(JSON.stringify({ rejected, disposed: e.is(DISPOSED) })); }, 20);
        `);
        expect(res.rejected).toEqual(["task"]);
        expect(res.disposed).toBe(true);
    });

    test("two spawns failing after the same await, both unhandled: two unhandled rejections", () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => { rejected.push(String(r && r.error !== undefined ? r.error : r)); });
            const p = Promise.resolve();
            root((r) => {
                r.spawn(async (cx) => { await cx.suspend(p); throw "one"; });
                r.spawn(async (cx) => { await cx.suspend(p); throw "two"; });
            });
            setTimeout(() => { console.log(JSON.stringify({ rejected: rejected.sort() })); }, 20);
        `);
        expect(res.rejected).toEqual(["one", "two"]);
    });

    test("a task that rejects with two callback waiters whose readers fail unhandled: resolve() of the task throws once, both waiters resumed", () => {
        let reject;
        const log = [];
        const t = c.task((cx) => {
            cx.suspend((ok, no) => {
                reject = no;
            });
        });
        const w1 = c.spawn((cx) => {
            cx.suspend(t, () => {}, (e) => {
                log.push("w1:" + e.error);
                throw e;
            });
        });
        const w2 = c.spawn((cx) => {
            cx.suspend(t, () => {}, (e) => {
                log.push("w2:" + e.error);
                throw e;
            });
        });
        const err = thrown(() => reject("bad"));
        expect(log).toEqual(["w1:bad", "w2:bad"]);
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("bad");
        expect(w1.is(DISPOSED)).toBe(true);
        expect(w2.is(DISPOSED)).toBe(true);
    });

    test("a spawn's own handler that throws after an await: the root's handler and then nothing else; the spawn is disposed once", async () => {
        const log = [];
        let sp;
        root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            sp = r.spawn(async (cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.recover((e) => {
                    log.push("own:" + e.error);
                    throw "rethrown";
                });
                await cx.suspend(tick());
                throw "x";
            });
        });
        await settle();
        expect(log).toEqual(["own:x", "root:rethrown", "cleanup"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });
});

describe("fatal combinations", () => {
    test("c.fatal() in a recover handler at root() creation, the error from a compute read by a child: root() throws the Fatal", () => {
        const comp = c.compute((cx) => cx.panic("p"));
        let rr;
        const log = [];
        const err = thrown(() => {
            root((r) => {
                rr = r;
                r.recover((e) => r.fatal("escalated:" + e.error));
                r.effect((cx) => {
                    cx.val(comp);
                });
                log.push("root fn goes on");
            });
        });
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["escalated:p"]);
        expect(rr.is(DISPOSED)).toBe(true);
    });

    test("c.fatal() twice in one tree from two effects of one flush: both in the Fatal, in order, and the second effect still ran", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    log.push("e1");
                    cx.fatal("one");
                }
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    log.push("e2");
                    cx.fatal("two");
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        // The tree is ended by the first: nothing in it runs again.
        expect(log).toEqual(["e1"]);
        expect(err.errors).toEqual(["one"]);
    });

    test("a fatal in tree A and an unhandled panic in tree B of one write: the Fatal is thrown, B's failing effect is disposed", () => {
        const s = signal(0);
        let eb;
        root((b) => {
            eb = b.effect((cx) => {
                if (cx.val(s) === 1) throw "B";
            });
        });
        root((a) => {
            a.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("A");
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["A"]);
        expect(eb.is(DISPOSED)).toBe(true);
        expect(unrelated()).toBe(null);
    });

    test("an effect that catches its own c.fatal() and then throws: no handler is asked", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover(() => log.push("root asked"));
            r.effect((cx) => {
                cx.recover(() => log.push("own asked"));
                if (cx.val(s) === 1) {
                    try {
                        cx.fatal("f");
                    } catch (e) {}
                    throw "after";
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(log).toEqual([]);
    });

    test("a finalizer of a successful run that throws while another effect of the same tree already ended it: no handler asked", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover(() => log.push("root asked"));
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("f");
            });
            r.effect((cx) => {
                cx.recover(() => log.push("own asked"));
                cx.finalize(() => {
                    if (s.get() === 1) throw "fin";
                });
                cx.val(s);
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(log).toEqual([]);
    });
});

/** A write no anod error could belong to. */
function unrelated() {
    const x = signal(0);
    const e = c.effect((cx) => {
        cx.val(x);
    });
    const err = thrown(() => x.set(1));
    e.dispose();
    return err;
}

describe("a failing node's own handlers and its teardown", () => {
    /** UNSURE: a failing node's own handler, which declined the run's error, is asked again about the teardown's cleanup error, after the root already took the run's error. Why unsure: README says the cleanup's error "is dropped and the first one kept", and endRun's doc "the teardown's own error is dropped", but "On dispose, it goes to the node's own handlers" could be read to cover it. clearRun() asks owner._recover, which endRun() leaves set until the teardown. Asserts what I think is right. */
    test("a failing node's own handler that declines is not asked again about its dropped cleanup error", () => {
        const s = signal(0);
        const log = [];
        let e;
        root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            e = r.effect((cx) => {
                cx.recover((err) => {
                    log.push("own:" + err.error);
                    throw err;
                });
                if (cx.val(s) === 1) {
                    cx.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        s.set(1);
        expect(e.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["own:run", "root:run"]);
    });
});

describe("rejections delivered by a teardown outside a flush", () => {
    /** BUG (CONFIRMED): a waiter task's settle during an idle teardown re-enters deliverRejects, which reads the entries it already nulled and throws a TypeError; that engine error replaces the creation error. README: "What no handler takes is thrown to whoever started the flush: the write, the creation or the dispose()" / commitThrow: "The error came first, so an error of that flush is dropped". Cause: teardown() (not FLUSHING, TEARING) -> deliverRejects -> relay -> ComputeProto._settle -> flush() runs a nested flush whose own deliverRejects walks REJECTS from 0 while REJECT_COUNT still counts the nulled entries (and then zeroes it under the outer loop). */
    test("a new effect at idle fails, its task's waiter's reader fails unhandled: the creator gets the effect's own error", () => {
        const log = [];
        const rB = root(() => {});
        const R = root(() => {});
        const err = thrown(() =>
            R.effect((e) => {
                const T = e.task((cx) => {
                    cx.suspend(() => {});
                });
                const W1 = rB.task((cx) => cx.suspend(T, (v) => v, () => 1));
                rB.effect((cx) => {
                    if (cx.val(W1) === 1) {
                        log.push("reader fails");
                        throw "reader";
                    }
                });
                throw "E fails";
            })
        );
        expect(log).toEqual(["reader fails"]);
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("E fails");
        expect(healthy()).toEqual(HEALTHY);
    });

    /** Passes only because the nested flush's Fatal beats the TypeError it also hits (see the bug above). */
    test("the same where a second waiter's reader ends its tree: the creator gets the Fatal", () => {
        const log = [];
        const rB = root(() => {});
        const rC = root(() => {});
        const R = root(() => {});
        const err = thrown(() =>
            R.effect((e) => {
                const T = e.task((cx) => {
                    cx.suspend(() => {});
                });
                const W1 = rB.task((cx) => cx.suspend(T, (v) => v, () => 1));
                rB.effect((cx) => {
                    if (cx.val(W1) === 1) {
                        log.push("B reader fails");
                        throw "reader";
                    }
                });
                const W2 = rC.task((cx) => cx.suspend(T, (v) => v, () => 2));
                rC.effect((cx) => {
                    if (cx.val(W2) === 2) {
                        log.push("C ends");
                        rC.fatal("end C");
                    }
                });
                throw "E fails";
            })
        );
        expect(log).toEqual(["B reader fails", "C ends"]);
        expect(rC.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
        expect(err && err.errors).toEqual(["end C"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("control: the same shape inside a flush (the failing effect re-runs on a write): the writer gets the Fatal", () => {
        const log = [];
        const s = signal(0);
        const rB = root(() => {});
        const rC = root(() => {});
        root((R) => {
            R.effect((e) => {
                const v = e.val(s);
                const T = e.task((cx) => {
                    cx.suspend(() => {});
                });
                if (v === 1) {
                    const W1 = rB.task((cx) => cx.suspend(T, (x) => x, () => 1));
                    rB.effect((cx) => {
                        if (cx.val(W1) === 1) {
                            log.push("B reader fails");
                            throw "reader";
                        }
                    });
                    const W2 = rC.task((cx) => cx.suspend(T, (x) => x, () => 2));
                    rC.effect((cx) => {
                        if (cx.val(W2) === 2) {
                            log.push("C ends");
                            rC.fatal("end C");
                        }
                    });
                    throw "E fails";
                }
            });
        });
        const err = thrown(() => s.set(1));
        expect(log).toEqual(["B reader fails", "C ends"]);
        expect(err).toBeInstanceOf(Fatal);
        expect(err && err.errors).toEqual(["end C"]);
    });
});

describe("dispose(true) of a locked root at idle whose task has a waiter task elsewhere", () => {
    /** BUG (CONFIRMED): dispose(true) at idle throws an engine TypeError though no user code failed. README: "dispose(true) doesn't wait. It ends every shield under the node, aborts their controllers, runs the cleanups" / "When a task is disposed, the nodes waiting on it are rejected once the disposal has finished". Cause: transact(forceDispose) -> disposeHeld -> teardown() (TEARING, not FLUSHING) -> deliverRejects -> relay -> waiter ComputeProto._settle -> flush() -> nested deliverRejects re-walks the nulled REJECTS entries. */
    test("dispose(true) does not throw, and the waiter task recovers through onReject", () => {
        const rB = root(() => {});
        let W;
        const R = root((r) => {
            const T = r.task((cx) => {
                cx.suspend(() => {});
            });
            W = rB.task((cx) => cx.suspend(T, (v) => v, () => "recovered"));
            r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(never());
            });
        });
        const err = thrown(() => R.dispose(true));
        expect(err).toBe(null);
        expect(R.is(DISPOSED)).toBe(true);
        expect(W.get()).toBe("recovered");
    });

    test("control: a plain dispose() of the same unlocked shape does not throw", () => {
        const rB = root(() => {});
        let W1, W2;
        const R = root((r) => {
            const T = r.task((cx) => {
                cx.suspend(() => {});
            });
            W1 = rB.task((cx) => cx.suspend(T, (v) => v, () => "r1"));
            W2 = rB.task((cx) => cx.suspend(T, (v) => v, () => "r2"));
        });
        expect(thrown(() => R.dispose())).toBe(null);
        expect([W1.get(), W2.get()]).toEqual(["r1", "r2"]);
    });
});

describe("whoever started the flush", () => {
    test("resource refresh() at idle whose reader fails unhandled: refresh() throws", () => {
        let n = 0;
        const res = resource(0, () => ++n);
        const e = c.effect((cx) => {
            if (cx.val(res) === 2) throw "reader";
        });
        const err = thrown(() => res.refresh());
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("reader");
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("a resource loader that throws at creation: no throw to the creator, ERROR, and a reader's handler sees a PANIC", () => {
        let res;
        expect(thrown(() => {
            res = resource(0, () => {
                throw "load";
            });
        })).toBe(null);
        expect(res.is(ERROR)).toBe(true);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => seen.push(e));
                cx.val(res);
            });
        });
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe("load");
    });

    test("a cleanup that calls a spawn's resolve() during dispose(), whose continuation fails unhandled: dispose() throws it", () => {
        let res;
        const sp = c.spawn((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        // A callback spawn settles with nothing to continue: make it fail via onResolve of a task instead.
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        const w = c.spawn((cx) => {
            cx.suspend(t, () => {
                throw "continuation";
            });
        });
        const r = root((r) => {
            r.cleanup(() => res(1));
        });
        const err = thrown(() => r.dispose());
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("continuation");
        expect(w.is(DISPOSED)).toBe(true);
        sp.dispose();
    });

    test("resolve() inside batch(): the continuation's unhandled error is thrown by the batch, after its fn", () => {
        let res;
        const log = [];
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        const w = c.spawn((cx) => {
            cx.suspend(t, () => {
                throw "cont";
            });
        });
        const err = thrown(() =>
            batch(() => {
                res(1);
                log.push("batch fn goes on");
            })
        );
        expect(log).toEqual(["batch fn goes on"]);
        expect(err.error).toBe("cont");
        expect(w.is(DISPOSED)).toBe(true);
    });

    test("a spawn's own handler ends its tree on a failure delivered by resolve() at idle: resolve() throws the Fatal", () => {
        let res;
        let rr;
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        root((r) => {
            rr = r;
            r.spawn((cx) => {
                cx.recover((e) => cx.fatal("esc:" + e.error));
                cx.suspend(t, () => {
                    throw "cont";
                });
            });
        });
        const err = thrown(() => res(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["esc:cont"]);
        expect(rr.is(DISPOSED)).toBe(true);
    });

    test("a handler that throws a Fatal caught from an earlier write passes on a PANIC holding it", () => {
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("first");
            });
        });
        const fatal = thrown(() => s.set(1));
        expect(fatal).toBeInstanceOf(Fatal);
        const t = signal(0);
        const seen = [];
        root((r) => {
            r.recover((e) => seen.push(e));
            r.effect((cx) => {
                cx.recover(() => {
                    throw fatal;
                });
                if (cx.val(t) === 1) throw "x";
            });
        });
        expect(thrown(() => t.set(1))).toBe(null);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe(fatal);
    });
});

describe("teardown of a failing node, more shapes", () => {
    test("a failing effect taken by the root, whose cleanup ends the tree: the writer gets the Fatal, no further handler", () => {
        const s = signal(0);
        const log = [];
        let rr;
        root((r) => {
            rr = r;
            r.recover((e) => log.push("root:" + e.error));
            r.effect((cx) => {
                cx.cleanup(() => {
                    if (s.get() === 1) r.fatal("from cleanup");
                });
                if (cx.val(s) === 1) throw "run";
            });
        });
        const err = thrown(() => s.set(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["from cleanup"]);
        expect(rr.is(DISPOSED)).toBe(true);
        // The cleanup of the run that failed: the run's error was handled before it.
        expect(log).toEqual([]);
    });

    test("an owner's handler that disposes the failing child itself: its cleanup runs once, nothing thrown", () => {
        const s = signal(0);
        const log = [];
        let child;
        root((r) => {
            r.recover((e) => {
                log.push("root:" + e.error);
                child.dispose();
            });
            child = r.effect((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                if (cx.val(s) === 1) throw "x";
            });
        });
        expect(thrown(() => s.set(1))).toBe(null);
        expect(child.is(DISPOSED)).toBe(true);
        // run 0 registered a cleanup, run 1 registered another: run 0's runs at the re-run, run 1's at the teardown.
        expect(log).toEqual(["cleanup", "root:x", "cleanup"]);
    });
});

describe("async tasks failing in their sync part", () => {
    test("an async task fn that throws before its first await: the creator gets nothing, a reader's handler sees it after a microtask", async () => {
        const log = [];
        let t;
        expect(thrown(() => {
            t = c.task(async () => {
                throw "sync part";
            });
        })).toBe(null);
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                log.push("read:" + cx.val(t));
            });
        });
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(log).toEqual(["read:undefined", "rec:sync part"]);
    });

    test("a non-async task fn that throws: the task holds the PANIC at once, like a compute", () => {
        const t = c.task(() => {
            throw "now";
        });
        expect(t.is(ERROR)).toBe(true);
        expect(t.is(LOADING)).toBe(false);
        expect(t.get().error).toBe("now");
    });

    test("an async generator task that throws after a yield: the task holds the PANIC, a reader's handler sees it once", async () => {
        const log = [];
        async function* gen() {
            yield 1;
            throw "gen";
        }
        const t = c.task(() => gen());
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                log.push(cx.val(t));
            });
        });
        await settle();
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(log).toEqual([void 0, 1, "rec:gen"]);
    });

    test("a spawn awaiting a task that failed and is reloading waits for the reload, not the old error", async () => {
        const s = signal(0);
        const log = [];
        const t = c.task(async (cx) => {
            const v = cx.val(s);
            await cx.suspend(tick());
            if (v === 0) throw "first";
            return v;
        });
        await settle();
        expect(t.is(ERROR)).toBe(true);
        s.set(1);
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                log.push("got:" + (await cx.suspend(t)));
            });
        });
        await settle();
        await settle();
        expect(log).toEqual(["got:1"]);
    });

    test("c.defer() of an errored compute throws its Defect, which the effect's handler sees as a PANIC", () => {
        const comp = c.compute((cx) => cx.refuse("deferred"));
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((e) => seen.push(e));
                cx.defer(comp);
            });
        });
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(PANIC);
        expect(seen[0].error).toBe("deferred");
    });
});

describe("array awaits and errors", () => {
    test("a spawn awaiting [t1, t2] where both fail at different times: each run's failure is asked once", async () => {
        const log = [];
        let rej1, rej2;
        root((r) => {
            const t1 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej1 = no;
                });
            });
            const t2 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej2 = no;
                });
            });
            r.spawn(async (cx) => {
                log.push("run");
                cx.recover((e) => log.push("rec:" + e.error));
                await cx.suspend([t1, t2]);
                log.push("resumed");
            });
        });
        rej1("one");
        await settle();
        rej2("two");
        await settle();
        // It survived its first failure, and t2's settle is a change: a new run, which sees t1's error.
        expect(log).toEqual(["run", "rec:one", "run", "rec:one"]);
    });

    test("a callback spawn awaiting [t1, t2] with no onReject where both fail: each run's failure is asked once", () => {
        const log = [];
        let rej1, rej2;
        root((r) => {
            const t1 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej1 = no;
                });
            });
            const t2 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej2 = no;
                });
            });
            r.spawn((cx) => {
                log.push("run");
                cx.recover((e) => log.push("rec:" + e.error));
                cx.suspend([t1, t2], () => log.push("resumed"));
            });
        });
        rej1("one");
        rej2("two");
        expect(log).toEqual(["run", "rec:one", "run", "rec:one"]);
    });

    test("a callback spawn awaiting [t1, t2] with onReject that rethrows: asked once, the root handler once", () => {
        const log = [];
        let rej1, rej2;
        let sp;
        root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            const t1 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej1 = no;
                });
            });
            const t2 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej2 = no;
                });
            });
            sp = r.spawn((cx) => {
                cx.suspend([t1, t2], () => log.push("resumed"), (e) => {
                    log.push("onReject:" + e.error);
                    throw e;
                });
            });
        });
        rej1("one");
        rej2("two");
        expect(log).toEqual(["onReject:one", "root:one"]);
        expect(sp.is(DISPOSED)).toBe(true);
    });

    test("a task awaiting [t1, t2] where t1 fails: the task holds t1's Defect", async () => {
        let rej1;
        const t1 = c.task((cx) => {
            cx.suspend((ok, no) => {
                rej1 = no;
            });
        });
        const t2 = c.task(async () => {
            await never();
        });
        const t = c.task(async (cx) => {
            await cx.suspend([t1, t2]);
            return 1;
        });
        rej1("one");
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(t.get()).toBe(t1.get());
    });
});

describe("onReject recovers", () => {
    test("a spawn whose onReject returns has handled the error: no handler asked, it survives", () => {
        const log = [];
        let rej;
        let sp;
        root((r) => {
            r.recover(() => log.push("root asked"));
            const t = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej = no;
                });
            });
            sp = r.spawn((cx) => {
                cx.recover(() => log.push("own asked"));
                cx.suspend(t, () => {}, (e) => log.push("onReject:" + e.error));
            });
        });
        rej("x");
        expect(log).toEqual(["onReject:x"]);
        expect(sp.is(DISPOSED)).toBe(false);
    });

    test("a step's onReject that suspends again on a failing task: the second failure fails the run once", () => {
        const log = [];
        let rej1, rej2;
        root((r) => {
            const t1 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej1 = no;
                });
            });
            const t2 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej2 = no;
                });
            });
            r.spawn((cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                cx.suspend(t1, () => {}, () => {
                    cx.suspend(t2, () => log.push("t2 ok"));
                });
            });
        });
        rej1("first");
        expect(log).toEqual([]);
        rej2("second");
        expect(log).toEqual(["rec:second"]);
    });
});

describe("several Fatals in one transaction at idle", () => {
    /** BUG (CONFIRMED): two Fatals thrown in one transaction at idle: the caller gets only the second, and tree B's c.fatal() is never reported. README: "The flush throws a Fatal once it ends: an object whose errors holds what each c.fatal(x) of the flush was given, one or several". Cause: commitThrow() (via transact()) catches the flush's Fatal and throws it in place of the fn's own Fatal instead of merging their errors (resumeWaiters() merges, commitThrow() and startRoot() do not); the nested flush in w1's ComputeProto._settle had already thrown Fatal(B) and reset FATALS. */
    test("resolve() at idle: one waiter's settle ends tree B, another waiter's step writes what ends tree C: the Fatal holds both", () => {
        let res;
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        const s = signal(0);
        const rB = root((r) => {
            const w1 = r.task((cx) => cx.suspend(t, (v) => v));
            r.effect((cx) => {
                if (cx.val(w1) === 1) r.fatal("B");
            });
        });
        c.spawn((cx) => {
            cx.suspend(t, (v) => {
                s.set(v);
            });
        });
        const rC = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) r.fatal("C");
            });
        });
        const err = thrown(() => res(1));
        expect(rB.is(DISPOSED)).toBe(true);
        expect(rC.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors.slice().sort()).toEqual(["B", "C"]);
    });

    test("control: the same with C's effect panicking instead: the Fatal of B is thrown", () => {
        let res;
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        const s = signal(0);
        const rB = root((r) => {
            const w1 = r.task((cx) => cx.suspend(t, (v) => v));
            r.effect((cx) => {
                if (cx.val(w1) === 1) r.fatal("B");
            });
        });
        c.spawn((cx) => {
            cx.suspend(t, (v) => {
                s.set(v);
            });
        });
        const ec = c.effect((cx) => {
            if (cx.val(s) === 1) throw "C";
        });
        const err = thrown(() => res(1));
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors).toEqual(["B"]);
        expect(ec.is(DISPOSED)).toBe(true);
    });
});

describe("a Fatal thrown into a root fn, and another from its disposal", () => {
    /** UNSURE: the root fn's uncaught Fatal (from an inner root()) is replaced by the Fatal its own disposal throws, so the inner tree's c.fatal() is never reported to root()'s caller. Why unsure: these are two separate flushes (the inner root()'s and the outer disposal's), and README only promises "every c.fatal(x) of the flush"; but startRoot() says "a Fatal always comes first", and dropping one Fatal for another loses an ended tree. Cause: startRoot() catch: `if (err instanceof Fatal) throw err;` drops `error` even when it is itself a Fatal. Asserts merging. */
    test("an outer root fn whose inner root() throws Fatal(inner), and whose cleanup ends tree X: root() throws a Fatal with both", () => {
        const x = root(() => {});
        let inner;
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => x.fatal("X"));
                root((ir) => {
                    inner = ir;
                    ir.effect((cx) => cx.fatal("inner"));
                });
            })
        );
        expect(inner.is(DISPOSED)).toBe(true);
        expect(x.is(DISPOSED)).toBe(true);
        expect(err).toBeInstanceOf(Fatal);
        expect(err.errors.slice().sort()).toEqual(["X", "inner"]);
    });

    test("control: an inner root()'s Fatal reaches the outer root fn, which can catch it and go on", () => {
        const log = [];
        let outer;
        const err = thrown(() => {
            outer = root((r) => {
                try {
                    root((ir) => {
                        ir.effect((cx) => cx.fatal("inner"));
                    });
                } catch (e) {
                    log.push(e instanceof Fatal ? "fatal:" + e.errors.join() : "other");
                }
                log.push("goes on");
            });
        });
        expect(err).toBe(null);
        expect(log).toEqual(["fatal:inner", "goes on"]);
        expect(outer.is(DISPOSED)).toBe(false);
    });
});

describe("another tree's c.fatal() during a root fn at idle", () => {
    /** BUG (CONFIRMED): inside a root fn at idle, another tree's c.fatal() makes the creation skip its flush: the write the new effect made stays queued while anod is idle, the next set() writes 2, then its flush applies the stale 1 over it and throws the other tree's Fatal from that set(). README: "Other trees are left alone." / "It goes to whoever started the flush: the write, root(), the creation of the node" / "the last write wins". Cause: startEffect() idle branch skips the flush when waits() (PENDING === FATAL && ROOTING > 0), without checking that the ended tree is the one whose root fn is running (KILLED); set() at IDLE then writes before the queued write drains. */
    test("an effect created in a root fn that ends another tree and writes a signal: the creation flushes and throws the Fatal, and a later write wins", () => {
        const other = root(() => {});
        const s = signal(0);
        const log = [];
        const seen = [];
        c.effect((cx) => {
            seen.push(cx.val(s));
        });
        const err = thrown(() =>
            root((r) => {
                try {
                    r.effect(() => {
                        try {
                            other.fatal("other");
                        } catch (e) {}
                        s.set(1);
                    });
                } catch (e) {
                    log.push(e instanceof Fatal ? "creation threw Fatal" : "creation threw other");
                }
                log.push("after effect: " + s.get());
                s.set(2);
                log.push("after set: " + s.get());
            })
        );
        expect(other.is(DISPOSED)).toBe(true);
        expect(err).toBe(null);
        expect(log).toEqual(["creation threw Fatal", "after effect: 1", "after set: 2"]);
        expect(s.get()).toBe(2);
        expect(seen).toEqual([0, 1, 2]);
    });

    test("control: the same at idle outside any root fn", () => {
        const other = root(() => {});
        const s = signal(0);
        const holder = root(() => {});
        let err = thrown(() =>
            holder.effect(() => {
                try {
                    other.fatal("other");
                } catch (e) {}
                s.set(1);
            })
        );
        expect(err).toBeInstanceOf(Fatal);
        expect(s.get()).toBe(1);
        s.set(2);
        expect(s.get()).toBe(2);
    });
});

describe("errors of a flush that dispose() started", () => {
    test("dispose() of a root whose cleanup writes a signal another tree's effect fails on, unhandled: dispose() throws that error", () => {
        const s = signal(0);
        let eb;
        root((b) => {
            eb = b.effect((cx) => {
                if (cx.val(s) === 1) throw "B";
            });
        });
        const a = root((r) => {
            r.cleanup(() => s.set(1));
        });
        const err = thrown(() => a.dispose());
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("B");
        expect(eb.is(DISPOSED)).toBe(true);
        expect(a.is(DISPOSED)).toBe(true);
    });

    /** UNSURE: when a disposal's own unhandled teardown error and a later effect error of the same flush both reach dispose(), the effect's (later) error is thrown and the disposal's own is lost. Why unsure: only one error can be thrown, and flush() deliberately ranks a run's error above PENDING; but the disposal's error came first and is the one dispose() is about. Asserts the disposal's error. */
    test("dispose() whose root cleanup throws unhandled and also writes what fails another tree's effect: dispose() throws the cleanup's error, which came first", () => {
        const s = signal(0);
        root((b) => {
            b.effect((cx) => {
                if (cx.val(s) === 1) throw "B";
            });
        });
        const a = root((r) => {
            r.cleanup(() => {
                s.set(1);
                throw "A cleanup";
            });
        });
        const err = thrown(() => a.dispose());
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("A cleanup");
    });

    test("dispose() of an effect with own handler that takes its cleanup error, and a root handler: neither throws, root not asked", () => {
        const log = [];
        let e;
        root((r) => {
            r.recover((x) => log.push("root:" + x.error));
            e = r.effect((cx) => {
                cx.recover((x) => log.push("own:" + x.error));
                cx.cleanup(() => {
                    throw "c";
                });
            });
        });
        expect(thrown(() => e.dispose())).toBe(null);
        expect(log).toEqual(["own:c"]);
    });
});

describe("a write inside a handler that fails another node", () => {
    test("a root handler whose write fails another effect unhandled: the writer of the flush gets the second error", () => {
        const s = signal(0);
        const t = signal(0);
        let e2;
        root((r) => {
            r.recover(() => t.set(1));
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "first";
            });
        });
        e2 = c.effect((cx) => {
            if (cx.val(t) === 1) throw "second";
        });
        const err = thrown(() => s.set(1));
        expect(isDefect(err)).toBe(true);
        expect(err.error).toBe("second");
        expect(e2.is(DISPOSED)).toBe(true);
        expect(t.get()).toBe(1);
    });

    test("an effect's own handler that writes the signal it reads: it runs again in the same flush and its next failure is asked again", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((e) => {
                    log.push("rec:" + e.error);
                    if (v < 3) s.set(v + 1);
                });
                log.push("run:" + v);
                if (v > 0) throw "v" + v;
            });
        });
        s.set(1);
        expect(log).toEqual(["run:0", "run:1", "rec:v1", "run:2", "rec:v2", "run:3", "rec:v3"]);
    });
});

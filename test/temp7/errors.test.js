import { describe, test, expect, isFatal, errorsOf } from "#test-runner";
import { signal, root, batch, c, REFUSE, PANIC, FATAL, DISPOSED, ERROR, LOADING, STABLE, DEFER } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, batch, DISPOSED, FATAL, PANIC, REFUSE } from ${JSON.stringify(src)};\nconst errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));\n` + body;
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
const later = (ms) => new Promise((r) => setTimeout(r, ms || 0));

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** A promise with its resolve and reject. */
function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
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

describe("a typical app: root, effects, computes", () => {
    /** README "Recovery": by an owner's handler, the node is disposed and the error swallowed; siblings are untouched. */
    test("a root handler that logs a failing effect's error: the write returns, the sibling keeps running", () => {
        const s = signal(0);
        const seen = [];
        const log = [];
        root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            const parsed = r.compute((cx) => {
                const v = cx.val(s);
                return v < 0 ? cx.refuse("negative") : v;
            });
            r.effect((cx) => {
                log.push("view " + cx.val(parsed));
            });
            r.effect((cx) => {
                log.push("raw " + cx.val(s));
            });
        });
        expect(thrown(() => c.set(s, -1))).toBe(null);
        expect(seen).toEqual(["negative"]);
        c.set(s, 5);
        expect(log).toEqual(["view 0", "raw 0", "raw -1", "raw 5"]);
    });

    /** README "Recovery": handled by the node's own handler, the node survives, and re-runs on the next change. */
    test("an effect's own handler: it survives and shows the value once the compute recovers", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const parsed = r.compute((cx) => {
                const v = cx.val(s);
                return v < 0 ? cx.refuse("negative") : v;
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    log.push("err " + err.error);
                });
                log.push("view " + cx.val(parsed));
            });
        });
        c.set(s, -1);
        c.set(s, 3);
        c.set(s, -2);
        c.set(s, 4);
        expect(log).toEqual(["view 0", "err negative", "view 3", "err negative", "view 4"]);
    });

    /** README "c.recover()": a REFUSE that reaches an effect becomes a PANIC with the same error. */
    test("the handler sees a PANIC carrying the refused error", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            const parsed = r.compute((cx) => (cx.val(s) < 0 ? cx.refuse("neg") : 1));
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err.type, err.error, err.inner);
                });
                cx.val(parsed);
            });
        });
        c.set(s, -1);
        expect(seen).toEqual([PANIC, "neg", null]);
    });

    /** README "Recovery": `throw err` passes the same error to the next handler and up the owners. */
    test("an own handler that rethrows: the root handler gets the very same Defect", () => {
        const s = signal(0);
        const seen = [];
        let comp;
        root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            comp = r.compute((cx) => {
                if (cx.val(s) === 1) throw new Error("boom");
                return 0;
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push(err);
                    throw err;
                });
                cx.val(comp);
            });
        });
        c.set(s, 1);
        expect(seen.length).toBe(2);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[0]).toBe(comp.get());
    });

    /** README "Recovery": c.panic(x) in a handler passes a new error on. */
    test("an own handler that calls c.panic(): the root handler gets the new PANIC", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.recover((err) => {
                seen.push(err.type, err.error);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    cx.panic("wrapped " + err.error);
                });
                if (cx.val(s) === 1) throw "inner";
            });
        });
        c.set(s, 1);
        expect(seen).toEqual([PANIC, "wrapped inner"]);
    });

    /** README "Recovery": handlers run in registration order; one that returns has handled it. */
    test("two handlers on one effect: the first that returns stops the walk", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover(() => log.push("root"));
            r.effect((cx) => {
                cx.recover((err) => {
                    log.push("first");
                    throw err;
                });
                cx.recover(() => {
                    log.push("second");
                });
                cx.recover(() => log.push("third"));
                if (cx.val(s) === 1) throw "x";
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["first", "second"]);
    });

    /** README "Recovery": a handler that returns has handled the error, whatever it returns. */
    test("a handler that returns a value (even a Defect-looking one) has handled the error", () => {
        const s = signal(0);
        let runs = 0;
        root((r) => {
            r.effect((cx) => {
                runs++;
                cx.recover((err) => err);
                if (cx.val(s) === 1) throw "x";
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        c.set(s, 2);
        expect(runs).toBe(3);
    });

    /** README "What the caller gets": what no handler takes is thrown to the write. */
    test("no handler anywhere: the write throws, the failing effect is disposed, the sibling still runs", () => {
        const s = signal(0);
        const log = [];
        let bad;
        root((r) => {
            bad = r.effect((cx) => {
                if (cx.val(s) === 1) throw "bad";
            });
            r.effect((cx) => {
                log.push(cx.val(s));
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("bad");
        expect(err.type).toBe(PANIC);
        expect(bad.is(DISPOSED)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });

    /** README "Recovery": handlers belong to a run; a surviving effect's next failure goes to its next run's handlers, once. */
    test("an effect that fails on every other write is asked once per failure", () => {
        const s = signal(0);
        let asked = 0;
        root((r) => {
            r.effect((cx) => {
                cx.recover(() => {
                    asked++;
                });
                if (cx.val(s) % 2 === 1) throw "odd";
            });
        });
        for (let i = 1; i <= 6; i++) c.set(s, i);
        expect(asked).toBe(3);
    });

    /** README "Recovery": an error in one effect does not affect its siblings or later writes. */
    test("after an effect fails unhandled, later writes reach every healthy node and throw nothing", () => {
        const a = signal(0);
        const b = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(a) === 1) throw "a";
            });
            r.effect((cx) => {
                log.push("b" + cx.val(b));
            });
        });
        expect(thrown(() => c.set(a, 1))).not.toBe(null);
        expect(thrown(() => c.set(a, 2))).toBe(null);
        expect(thrown(() => c.set(b, 1))).toBe(null);
        expect(log).toEqual(["b0", "b1"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "Recovery": a node's error reaches the handlers of its owners, nearest first. */
    test("a nested effect's failure taken by its parent: the child is disposed, the parent re-creates it on its next run", () => {
        const s = signal(0);
        const show = signal(1);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.val(show);
                cx.recover((err) => log.push("parent took " + err.error));
                cx.effect((cx2) => {
                    const v = cx2.val(s);
                    if (v === 1) throw "child";
                    log.push("child " + v);
                });
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        c.set(show, 2);
        c.set(s, 3);
        expect(log).toEqual(["child 0", "parent took child", "child 2", "child 3"]);
    });
});

describe("computes and the Defect they hold", () => {
    /** README "Error recovery in depth": a Defect keeps its identity through reads. */
    test("a compute reading a failed compute holds the very same Defect", () => {
        const s = signal(0);
        const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("a") : 1));
        const b = c.compute((cx) => cx.val(a) + 1);
        c.set(s, 1);
        expect(a.get()).toBe(b.get());
        expect(b.is(ERROR)).toBe(true);
    });

    /** README: a bound node with an errored dep fails without calling its fn, passing the Defect on. */
    test("a bound compute on a failed dep is not called and holds the dep's Defect", () => {
        const s = signal(0);
        let calls = 0;
        const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("a") : 1));
        const b = c.compute(a, (v) => {
            calls++;
            return v + 1;
        });
        expect(b.get()).toBe(2);
        c.set(s, 1);
        expect(b.get()).toBe(a.get());
        expect(calls).toBe(1);
        c.set(s, 2);
        expect(b.get()).toBe(2);
        expect(calls).toBe(2);
    });

    /** README: `return c.refuse(c.rejected(input))` passes the same Defect on. */
    test("c.refuse(c.rejected(input)) keeps the input's Defect", () => {
        const s = signal(0);
        const input = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("bad") : 1));
        const out = c.compute((cx) => {
            const err = cx.rejected(input);
            if (err) return cx.refuse(err);
            return cx.val(input);
        });
        c.set(s, 1);
        expect(out.get()).toBe(input.get());
        expect(out.get().type).toBe(REFUSE);
    });

    /** README: a compute that catches a failed read and returns a fallback is not failed. */
    test("a compute that catches a failed read returns its fallback and recovers its readers", () => {
        const s = signal(0);
        const log = [];
        const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("a") : cx.val(s)));
        const safe = c.compute((cx) => {
            try {
                return cx.val(a);
            } catch (e) {
                return "fallback:" + e.error;
            }
        });
        root((r) => {
            r.effect((cx) => {
                log.push(cx.val(safe));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual([0, "fallback:a", 2]);
        expect(safe.is(ERROR)).toBe(false);
    });

    /** README "c.panic()": anything thrown is a PANIC holding the value. */
    test("a compute that throws an Error holds a PANIC with that Error", () => {
        const e = new TypeError("t");
        const a = c.compute(() => {
            throw e;
        });
        expect(a.get().type).toBe(PANIC);
        expect(a.get().error).toBe(e);
        expect(a.is(ERROR)).toBe(true);
    });

    /** README: is(ERROR) is the failure state, false again after a successful run. */
    test("is(ERROR) follows the compute in and out of failure", () => {
        const s = signal(0);
        const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("x") : 0));
        a.get();
        expect(a.is(ERROR)).toBe(false);
        c.set(s, 1);
        a.get();
        expect(a.is(ERROR)).toBe(true);
        c.set(s, 2);
        a.get();
        expect(a.is(ERROR)).toBe(false);
    });

    /** README c.rejected(): returns the Defect or null without throwing, and subscribes. */
    test("an effect using c.rejected() renders the error, then the value once it recovers", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const a = r.compute((cx) => (cx.val(s) < 0 ? cx.refuse("neg") : cx.val(s)));
            r.effect((cx) => {
                const err = cx.rejected(a);
                if (err) {
                    log.push("error " + err.error);
                    return;
                }
                log.push("value " + cx.val(a));
            });
        });
        c.set(s, -1);
        c.set(s, -2);
        c.set(s, 7);
        expect(log).toEqual(["value 0", "error neg", "error neg", "value 7"]);
    });

    /** README "c.cleanup()": a compute's throwing cleanup fails its re-run, and the next change runs it again. */
    test("a compute whose cleanup throws once: it fails once, then computes again on the next change", () => {
        const s = signal(0);
        let thrownOnce = false;
        const a = c.compute((cx) => {
            const v = cx.val(s);
            cx.cleanup(() => {
                if (!thrownOnce) {
                    thrownOnce = true;
                    throw "cleanup";
                }
            });
            return v;
        });
        expect(a.get()).toBe(0);
        c.set(s, 1);
        expect(a.get().error).toBe("cleanup");
        c.set(s, 2);
        expect(a.get()).toBe(2);
    });
});

describe("cleanups and finalizers in an ordinary re-run", () => {
    /** README "c.cleanup()": on a re-run, a cleanup's error goes to the run's own handlers; handled, the node re-runs. */
    test("an effect whose cleanup throws on re-run, own handler: the handler gets it and the fn runs", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("handled " + err.error));
                cx.cleanup(() => {
                    if (v === 0) throw "c0";
                });
                log.push("run " + v);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(log).toEqual(["run 0", "handled c0", "run 1"]);
    });

    /** README "c.cleanup()": unhandled by the run's own handlers, it goes up the owners and the node is disposed. */
    test("an effect whose cleanup throws on re-run, only the root handles: the effect is disposed, its fn does not run", () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            eff = r.effect((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    log.push("cleanup " + v);
                    if (v === 0) throw "c0";
                });
                log.push("run " + v);
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run 0", "cleanup 0", "root c0"]);
        expect(eff.is(DISPOSED)).toBe(true);
    });

    /** README "c.cleanup()": cleanups run in reverse order, and one that throws doesn't stop the rest. */
    test("the second cleanup throws: the first still runs, the error is handled once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
                cx.recover((err) => log.push("handled " + err.error));
                cx.cleanup(() => log.push("c1"));
                cx.cleanup(() => {
                    log.push("c2");
                    throw "c2";
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["c2", "c1", "handled c2"]);
    });

    /** README "c.finalize()": a finalizer that throws fails the run with a PANIC; an own handler takes it. */
    test("a sync effect whose finalizer throws, own handler: the handler sees a PANIC, the effect lives on", () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push(err.type + ":" + err.error));
                cx.finalize(() => {
                    if (v === 1) throw "fin";
                });
                log.push("run " + v);
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run 0", "run 1", PANIC + ":fin", "run 2"]);
        expect(eff.is(DISPOSED)).toBe(false);
    });

    /** README "c.finalize()": finalizers run whether the run succeeded or threw, once. */
    test("a sync effect that throws runs its finalizer once, before its handler is done", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.finalize(() => log.push("fin " + v));
                cx.recover(() => log.push("rec " + v));
                if (v === 1) throw "x";
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["fin 0", "fin 1", "rec 1", "fin 2"]);
    });

    /** README "c.cleanup()": a failed run's cleanups (registered before the throw) still run on the next run. */
    test("a cleanup registered before a handled throw runs at the next run, once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover(() => {});
                cx.cleanup(() => log.push("cleanup " + v));
                if (v === 1) throw "x";
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["cleanup 0", "cleanup 1"]);
    });

    /** README "c.cleanup()": on dispose, an unhandled cleanup error is thrown by dispose(). */
    test("disposing a root whose effect's cleanup throws, no handler: dispose() throws a PANIC, the other cleanups ran", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw "eff";
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("other"));
            });
        });
        const err = thrown(() => r.dispose());
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("eff");
        expect(log).toEqual(["other", "root cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("writes made by failing nodes", () => {
    /** commitThrow doc / README: a failing run's writes made before it threw are committed. */
    test("an effect that writes a status signal and then throws: the write lands", () => {
        const s = signal(0);
        const status = signal("idle");
        const log = [];
        root((r) => {
            r.recover(() => {});
            r.effect((cx) => {
                log.push("status " + cx.val(status));
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.set(status, "failing");
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        expect(status.get()).toBe("failing");
        expect(log).toEqual(["status idle", "status failing"]);
    });

    /** README: a handler that writes a signal is a common UI pattern: the error message shows. */
    test("a root handler that writes an error message signal: the view effect shows it", () => {
        const s = signal(0);
        const message = signal("");
        const log = [];
        root((r) => {
            r.recover((err) => {
                c.set(message, "Error: " + err.error);
            });
            r.effect((cx) => {
                log.push("msg [" + cx.val(message) + "]");
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "oops";
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(log).toEqual(["msg []", "msg [Error: oops]"]);
    });

    /** README: an own handler can write with c.set(); the write lands in the same flush. */
    test("an own handler that writes an error signal with c.set(): it lands, and the effect survives", () => {
        const s = signal(0);
        const message = signal("");
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("msg [" + cx.val(message) + "]");
            });
            r.effect((cx) => {
                cx.recover((err) => cx.set(message, "E " + err.error));
                if (cx.val(s) === 1) throw "oops";
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["msg []", "msg [E oops]"]);
    });

    /** README "Batching" and "What the caller gets": an unhandled failure in a batch's flush is thrown once all writes landed. */
    test("a batch whose flush fails an effect: every write lands, the batch throws once", () => {
        const a = signal(0);
        const b = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(a) === 1) throw "a";
            });
        });
        const err = thrown(() =>
            batch(() => {
                c.set(a, 1);
                c.set(b, 1);
            })
        );
        expect(err.error).toBe("a");
        expect(a.get()).toBe(1);
        expect(b.get()).toBe(1);
    });

    /** README "What the caller gets": an updater that throws inside a flush reaches the caller as a PANIC holding it. */
    test("c.set() with an updater that throws, from an effect: the writer gets a PANIC holding the raw value", () => {
        const s = signal(0);
        const t = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    cx.set(t, () => {
                        throw "upd";
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("upd");
        expect(t.get()).toBe(0);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("batch and root inside runs", () => {
    /** README "What the caller gets": a batch() inside a run passes its fn's raw throw to the code around it. */
    test("a batch() inside an effect whose fn throws: the effect's handler sees a PANIC with the raw value", () => {
        const s = signal(0);
        const seen = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => seen.push(err.type, err.error));
                if (cx.val(s) === 1) {
                    batch(() => {
                        throw "inner";
                    });
                }
            });
        });
        c.set(s, 1);
        expect(seen).toEqual([PANIC, "inner"]);
    });

    /** README: writes inside a batch inside an effect still reach their readers. */
    test("a batch() inside an effect writing two signals: the reader runs once with both", () => {
        const s = signal(0);
        const x = signal(0);
        const y = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push(cx.val(x) + "," + cx.val(y));
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) {
                    batch(() => {
                        cx.set(x, 1);
                        cx.set(y, 1);
                    });
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["0,0", "1,1"]);
    });

    /** README "root": a root fn that throws disposes the root (cleanups run) and throws a PANIC. */
    test("a root fn that throws an Error after creating effects: root() throws a PANIC, the children's cleanups ran", () => {
        const log = [];
        const e = new Error("setup");
        const err = thrown(() =>
            root((r) => {
                r.effect((cx) => {
                    cx.cleanup(() => log.push("child cleanup"));
                });
                throw e;
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(e);
        expect(log).toEqual(["child cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "Recovery": an effect failing at creation inside a root fn, the root handler takes it, and the fn goes on. */
    test("an effect failing at creation under a root handler: root() returns and later effects are created", () => {
        const log = [];
        const s = signal(0);
        let r0;
        expect(
            thrown(() => {
                r0 = root((r) => {
                    r.recover((err) => log.push("root " + err.error));
                    r.effect(() => {
                        throw "first";
                    });
                    r.effect((cx) => {
                        log.push("second " + cx.val(s));
                    });
                });
            })
        ).toBe(null);
        c.set(s, 1);
        expect(log).toEqual(["root first", "second 0", "second 1"]);
        r0.dispose();
    });

    /** README "Recovery": an effect's own handler registered before its throw takes a creation error, and the effect survives. */
    test("an effect failing at creation with its own handler: it survives and runs on its next change", () => {
        const s = signal(0);
        const log = [];
        let eff;
        root((r) => {
            eff = r.effect((cx) => {
                cx.recover((err) => log.push("handled " + err.error));
                const v = cx.val(s);
                if (v === 0) throw "zero";
                log.push("run " + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["handled zero", "run 1"]);
        expect(eff.is(DISPOSED)).toBe(false);
    });

    /** README "Fatal errors": root() throws the FATAL; the tree is torn down. */
    test("c.fatal() in an effect at creation: root() throws a FATAL, the root's cleanups ran, the handler was not asked", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.recover(() => log.push("handler"));
                r.cleanup(() => log.push("cleanup"));
                r.effect((cx) => {
                    cx.fatal("offline");
                });
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("offline");
        expect(log).toEqual(["cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "Fatal errors": a later c.fatal() on a write ends the tree and the write throws it. */
    test("c.fatal() in an effect on a later write: the write throws FATAL, the tree is gone, other trees run", () => {
        const s = signal(0);
        const log = [];
        let r1;
        root((r) => {
            r1 = r;
            r.effect((cx) => {
                if (cx.val(s) === 1) cx.fatal("end");
            });
        });
        root((r) => {
            r.effect((cx) => {
                log.push(cx.val(s));
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(r1.is(DISPOSED)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });
});

describe("tasks and spawns", () => {
    /** README "c.recover()": a rejected promise is a PANIC; an own handler takes it and the spawn survives. */
    test("a spawn awaiting a rejected fetch with its own handler: asked once with a PANIC, re-runs on the next change", async () => {
        const url = signal("/a");
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                const u = cx.val(url);
                cx.recover((err) => log.push(err.type + " " + err.error));
                const res = await cx.suspend(u === "/a" ? Promise.reject("404") : Promise.resolve("ok"));
                log.push("got " + res);
            });
        });
        await settle();
        c.set(url, "/b");
        await settle();
        expect(log).toEqual([PANIC + " 404", "got ok"]);
    });

    /** README "Recovery": a spawn without a handler goes to its root's; it is disposed, a sibling is not. */
    test("a spawn failing after an await, only the root handles: the spawn is disposed, its sibling runs on", async () => {
        const s = signal(0);
        const log = [];
        let sp;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            sp = r.spawn(async (cx) => {
                cx.val(s);
                await cx.suspend(tick());
                throw "late";
            });
            r.spawn(async (cx) => {
                const v = cx.val(s);
                await cx.suspend(tick());
                log.push("sib " + v);
            });
        });
        await settle();
        expect(sp.is(DISPOSED)).toBe(true);
        c.set(s, 1);
        await settle();
        expect(log.slice().sort()).toEqual(["root late", "sib 0", "sib 1"]);
    });

    /** README: an awaited task's Defect keeps its identity; try/catch around the await works. */
    test("a spawn catching an awaited task's refusal gets that very Defect and carries on", async () => {
        const log = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                return cx.refuse("nope");
            });
            r.spawn(async (cx) => {
                try {
                    await cx.suspend(t);
                } catch (e) {
                    log.push(e === t.get() ? "same" : "other", e.type, e.error);
                    return;
                }
                log.push("no throw");
            });
        });
        await settle();
        expect(log).toEqual(["same", REFUSE, "nope"]);
    });

    /** README: a task awaiting a failed task holds its Defect, identity kept. */
    test("a task awaiting a rejected task holds the same Defect", async () => {
        let a, b;
        root((r) => {
            a = r.task(async (cx) => {
                await cx.suspend(tick());
                throw "a failed";
            });
            b = r.task(async (cx) => {
                return await cx.suspend(a);
            });
        });
        await settle();
        expect(a.is(ERROR)).toBe(true);
        expect(b.is(ERROR)).toBe(true);
        expect(b.get()).toBe(a.get());
    });

    /** README "Async state checks": the loading, error, data example. */
    test("the README pending/rejected effect: Loading, then Error", async () => {
        const log = [];
        const d = deferred();
        root((r) => {
            const data = r.task(async (cx) => {
                return await cx.suspend(d.promise);
            });
            r.effect((cx) => {
                if (cx.pending(data)) return log.push("Loading");
                const err = cx.rejected(data);
                if (err) return log.push("Error " + err.error);
                log.push("Data " + cx.val(data));
            });
        });
        d.reject("down");
        await settle();
        expect(log).toEqual(["Loading", "Error down"]);
    });

    /** startedLoading doc / README: a failed task keeps its failure while it loads again; c.pending() sees the reload, then success clears it. */
    test("a failed task reloading: pending true while c.rejected() still has the old error, then the data", async () => {
        const id = signal(1);
        const log = [];
        const ds = [deferred(), deferred()];
        root((r) => {
            const data = r.task(async (cx) => {
                const i = cx.val(id);
                return await cx.suspend(ds[i - 1].promise);
            });
            r.effect((cx) => {
                const p = cx.pending(data);
                const err = cx.rejected(data);
                log.push((p ? "L" : "-") + (err ? "E:" + err.error : "") + (!p && !err ? "D:" + cx.val(data) : ""));
            });
        });
        ds[0].reject("x");
        await settle();
        c.set(id, 2);
        ds[1].resolve("ok");
        await settle();
        expect(log).toEqual(["L", "-E:x", "LE:x", "-D:ok"]);
    });

    /** README: c.val() of a failed task throws its Defect; an own handler takes it and the spawn re-runs when the task recovers. */
    test("a spawn reading a task with c.val() that fails then recovers", async () => {
        const id = signal(1);
        const log = [];
        root((r) => {
            const t = r.task(async (cx) => {
                const i = cx.val(id);
                await cx.suspend(tick());
                if (i === 1) throw "first";
                return i;
            });
            r.spawn(async (cx) => {
                cx.recover((err) => log.push("err " + err.error));
                const v = await cx.suspend(t);
                log.push("val " + v);
            });
        });
        await settle();
        c.set(id, 2);
        await settle();
        expect(log).toEqual(["err first", "val 2"]);
    });

    /** README "Recovery": an error after an await reaches the handler registered before the await. */
    test("a spawn whose handler is registered after the await still gets the error", async () => {
        const log = [];
        root((r) => {
            r.recover(() => log.push("root"));
            r.spawn(async (cx) => {
                await cx.suspend(tick());
                cx.recover((err) => log.push("own " + err.error));
                throw "late";
            });
        });
        await settle();
        expect(log).toEqual(["own late"]);
    });

    /** README "Recovery": a spawn's sync part failing at creation goes to the root handler; root() returns. */
    test("a spawn that throws before its first await, root handler: root() returns, the handler is asked once", async () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.recover((err) => log.push("root " + err.error));
                r.spawn(async () => {
                    throw "sync part";
                });
            })
        );
        await settle();
        expect(err).toBe(null);
        expect(log).toEqual(["root sync part"]);
    });

    /** README "c.suspend()" staleness: a stale rejection is dropped, nothing asked. */
    test("a rejection arriving after the spawn re-ran is dropped: no handler is asked", async () => {
        const s = signal(0);
        const log = [];
        const ds = [deferred(), deferred()];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn(async (cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("own " + err.error));
                log.push("got " + (await cx.suspend(ds[v].promise)));
            });
        });
        c.set(s, 1);
        ds[0].reject("stale");
        ds[1].resolve("fresh");
        await settle();
        expect(log).toEqual(["got fresh"]);
    });

    /** README "Recovery": a spawn's handler that writes a signal after an await: the view updates. */
    test("a spawn's own handler, after an await, writes an error signal that a view effect shows", async () => {
        const message = signal("");
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("[" + cx.val(message) + "]");
            });
            r.spawn(async (cx) => {
                cx.recover((err) => cx.set(message, "failed: " + err.error));
                await cx.suspend(Promise.reject("net"));
            });
        });
        await settle();
        expect(log).toEqual(["[]", "[failed: net]"]);
    });

    /** README "Recovery": the root handler is asked for a spawn's failure after an await, and writes a signal. */
    test("a root handler writing a signal for a spawn failing after an await: the view updates", async () => {
        const message = signal("");
        const log = [];
        root((r) => {
            r.recover((err) => c.set(message, "root: " + err.error));
            r.effect((cx) => {
                log.push("[" + cx.val(message) + "]");
            });
            r.spawn(async (cx) => {
                await cx.suspend(tick());
                throw "x";
            });
        });
        await settle();
        expect(log).toEqual(["[]", "[root: x]"]);
    });

    /** README "Stale activation safety": a waiter on a disposed task is rejected with a PANIC. */
    test("a spawn awaiting a task of another root that is disposed: its handler gets a PANIC", async () => {
        const log = [];
        let t;
        const r1 = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(new Promise(() => {}));
            });
        });
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((err) => log.push(err.type));
                await cx.suspend(t);
                log.push("resumed");
            });
        });
        expect(thrown(() => r1.dispose())).toBe(null);
        await settle();
        expect(log).toEqual([PANIC]);
    });

    /** README "Callback": a reject from the callback form fails the run; onReject that returns recovers. */
    test("a task built with c.suspend(task, onResolve, onReject): onReject's value is the task's value", () => {
        const s = signal(0);
        const src = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("bad") : "good"));
        const t = c.task((cx) => cx.suspend(src, (v) => "ok " + v, (e) => "fallback " + e.error));
        expect(t.get()).toBe("ok good");
        c.set(s, 1);
        expect(t.get()).toBe("fallback bad");
        expect(t.is(ERROR)).toBe(false);
    });

    /** README "Callback": without onReject, the error fails the node and reaches c.recover(). */
    test("a callback spawn without onReject on a failing compute: its handler is asked once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const src = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("bad") : "good"));
            r.spawn((cx) => {
                cx.recover((err) => log.push("rec " + err.type + " " + err.error));
                cx.suspend(src, (v) => log.push("v " + v));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["v good", "rec " + PANIC + " bad", "v good"]);
    });
});

describe("unhandled async errors", () => {
    /** README "Recovery": what no handler takes after an await is an unhandled rejection, as a plain async fn's would. */
    test("a spawn failing after an await, no handler: one unhandled rejection holding the PANIC", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push([e.type, e.error]));
            root((r) => {
                r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    throw "late";
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual([[PANIC, "late"]]);
    });

    /** README "Recovery": the rejection goes to whoever called resolve()/reject(), so nothing else is unhandled. */
    test("a callback spawn rejected from a timer: the reject() call throws the PANIC, no unhandled rejection", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push("unhandled " + e.error));
            let rej;
            root((r) => {
                r.spawn((cx) => {
                    cx.suspend((res, reject) => { rej = reject; });
                });
            });
            setTimeout(() => {
                try { rej("timer"); seen.push("no throw"); } catch (e) { seen.push("caught " + e.type + " " + e.error); }
                setTimeout(() => console.log(JSON.stringify(seen)), 10);
            }, 0);
        `);
        expect(out).toEqual(["caught " + PANIC + " timer"]);
    });
});

describe("teardown errors of children on an owner's re-run", () => {
    /** README "c.cleanup()": a child's teardown error goes to the re-running owner's own handlers; handled, it re-runs. */
    test("a child's cleanup throws when its parent re-runs: the parent's handler takes it and the parent re-runs", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("parent " + err.error));
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        if (v === 0) throw "child cleanup";
                    });
                });
                log.push("parent run " + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["parent run 0", "parent child cleanup", "parent run 1"]);
    });

    /** README "c.cleanup()": on dispose (here, by its owner's re-run), a cleanup error goes to the node's own handlers first. */
    test("a child whose own handler takes its cleanup error on its parent's re-run: the parent is not asked", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("parent " + err.error));
                cx.effect((cx2) => {
                    cx2.recover((err) => log.push("child " + err.error));
                    cx2.cleanup(() => {
                        if (v === 0) throw "cc";
                    });
                });
                log.push("run " + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run 0", "child cc", "run 1"]);
    });

    /** README "c.cleanup()": a compute disposed with its owner sends its cleanup error to the owner's handlers. */
    test("a compute owned by an effect whose cleanup throws on the effect's re-run: the effect's handler takes it", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("handled " + err.error));
                const d = cx.compute((cx2) => {
                    cx2.cleanup(() => {
                        if (v === 0) throw "compute cleanup";
                    });
                    return v;
                });
                log.push("d " + cx.val(d));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["d 0", "handled compute cleanup", "d 1"]);
    });
});

describe("creating nodes that fail", () => {
    /** failStart doc: a child's creation error is asked of the owner chain once; handled, the creator goes on. */
    test("a parent effect whose handler takes its child's creation error: the parent's fn goes on after c.effect()", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("parent took " + err.error));
                cx.effect(() => {
                    if (v === 1) throw "child";
                });
                log.push("after child " + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["after child 0", "parent took child", "after child 1"]);
    });

    /** README "Recovery": a child created after an await failing at creation goes to the spawn's handler; the spawn goes on. */
    test("a spawn creating a failing effect after an await: its handler takes it, the continuation goes on", async () => {
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((err) => log.push("spawn took " + err.error));
                await cx.suspend(tick());
                cx.effect(() => {
                    throw "child";
                });
                log.push("continued");
            });
        });
        await settle();
        expect(log).toEqual(["spawn took child", "continued"]);
    });

    /** FIXED 2026-11-22, was BUG: a child created after an await that fails at creation, declined by every owner, makes the continuation fail with the same error, and the spawn's and root's handlers are asked about it a second time. Root cause: src/internal.js:7161 (startEffect at idle) and 7541 (the flush in commitThrow) clear UNHANDLED before the continuation's run fails, so endRun (7268) sees rethrown === false and asks the declined owners again. In a sync run the marker survives to the creator's endRun. README "Recovery": a handler that throws passes the error on; each owner is asked once, as failStart's doc says ("The effect's handlers and owner chain see it once"). */
    test("a spawn creating a failing effect after an await, its handler logs and rethrows, none takes it: the handler is asked once", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push("unhandled " + e.error));
            root((r) => {
                r.spawn(async (cx) => {
                    cx.recover((err) => { seen.push("spawn " + err.error); throw err; });
                    await cx.suspend(Promise.resolve());
                    cx.effect(() => { throw "child"; });
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual(["spawn child", "unhandled child"]);
    });

    /** README "global c": an effect on the global c that fails at creation throws to its creator. */
    test("c.effect() on the global c failing at creation: the creator gets the PANIC, the engine is healthy", () => {
        const err = thrown(() =>
            c.effect(() => {
                throw "global";
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("global");
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "Fatal errors": an effect made on the global c is the top of its tree; its c.fatal() ends it, the write throws FATAL. */
    test("c.fatal() in an effect on the global c: the write throws FATAL, its child and cleanups are gone", () => {
        const s = signal(0);
        const log = [];
        const e = c.effect((cx) => {
            cx.cleanup(() => log.push("cleanup"));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child cleanup"));
            });
            if (cx.val(s) === 1) cx.fatal("bye");
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("bye");
        expect(e.is(DISPOSED)).toBe(true);
        /** The re-run tore down the first run's, the FATAL the second's. */
        expect(log).toEqual(["child cleanup", "cleanup", "child cleanup", "cleanup"]);
        expect(thrown(() => c.set(s, 2))).toBe(null);
    });

    /** README "Recovery": a root's recover() is the last line of defense; registered on the root handle after setup it still counts. */
    test("a root handler registered on the root handle after root() returned is asked", () => {
        const s = signal(0);
        const log = [];
        const r = root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "late";
            });
        });
        r.recover((err) => log.push(err.error));
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(log).toEqual(["late"]);
    });
});

describe("stable and bound effects", () => {
    /** FIXED 2026-11-23, was UNSURE (decided: yes, a stable node stays in setup until a run completes without throwing): should a stable node whose first run failed before reaching all its reads stay in setup until a run completes? README "STABLE" freezes the deps of "its first run"; today a sync effect (or compute) freezes the reads before the throw (FLAG_SETUP cleared in _update's finally, src/internal.js:3552), so it never hears from `b`, while a stable spawn failing the same way stays in setup and tracks `b` on its next run (its first activation never settled). An app whose stable view starts on a refused compute never updates for the rest. */
    test("a stable effect whose first run fails on its first read: once that recovers, it tracks the reads it never reached", () => {
        const s = signal(0);
        const b = signal("b0");
        const log = [];
        root((r) => {
            const a = r.compute((cx) => (cx.val(s) === 0 ? cx.refuse("not yet") : cx.val(s)));
            r.effect(
                (cx) => {
                    cx.recover((err) => log.push("err " + err.error));
                    log.push(cx.val(a) + " " + cx.val(b));
                },
                STABLE
            );
        });
        c.set(s, 1);
        c.set(b, "b1");
        expect(log).toEqual(["err not yet", "1 b0", "1 b1"]);
    });

    /** README "Effect": a bound effect fails without calling its fn on a failed dep; the root takes it; others live on. */
    test("a bound effect on a failed compute under a root handler: disposed, and the root handler is asked once", () => {
        const s = signal(0);
        const log = [];
        let e;
        root((r) => {
            r.recover((err) => log.push("root " + err.type + " " + err.error));
            const a = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("r") : cx.val(s)));
            e = r.effect(a, (v) => log.push("v " + v));
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["v 0", "root " + PANIC + " r"]);
        expect(e.is(DISPOSED)).toBe(true);
    });

    /** README "Effect"/DEFER: a DEFER effect does not run at creation; on its first change failing, its owner's handler is asked. */
    test("a DEFER bound effect that throws on its first change: the root handler is asked once", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.effect(s, (v) => {
                throw "v" + v;
            }, DEFER);
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["root v1"]);
    });
});

describe("actions", () => {
    /** README "Action": an error in an action goes to its owner's handlers, and the action is disposed. */
    test("an action that throws: the owner's handler is asked, the action is disposed and runs no more", () => {
        const s = signal(0);
        const log = [];
        let a;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            a = r.on(s, (v) => {
                log.push("run " + v);
                if (v === 1) throw "act";
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run 0", "run 1", "root act"]);
        expect(a.is(DISPOSED)).toBe(true);
    });

    /** README "Action": an error in a compute an action reads goes to its owner's c.recover(). */
    test("an action reading a refused compute: the owner's handler sees a PANIC with the refused error", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push(err.type + " " + err.error));
            const d = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("no") : 0));
            r.on(d, () => {});
        });
        c.set(s, 1);
        expect(log).toEqual([PANIC + " no"]);
    });

    /** README "Action": an action fails by throwing, a PANIC. */
    test("an action's throw: the owner's handler gets a PANIC, the write does not throw", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push(err.type === PANIC ? err.error : "?"));
            r.on(s, (v) => {
                if (v === 1) throw "pan";
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(log).toEqual(["pan"]);
    });

    /** README "Action": unhandled, the write throws; the action is gone; healthy after. */
    test("an action failing with no handler: the write throws once, later writes throw nothing", () => {
        const s = signal(0);
        root((r) => {
            r.on(s, (v) => {
                if (v === 1) throw "act";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.error).toBe("act");
        expect(thrown(() => c.set(s, 2))).toBe(null);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("tasks: refusals and callbacks", () => {
    /** README "c.refuse()": a task keeps its previous value until the activation settles, then holds the REFUSE. */
    test("an async task that refuses after an await: the old value while loading, then a REFUSE", async () => {
        const id = signal(1);
        const d = deferred();
        const t = c.task(async (cx) => {
            const i = cx.val(id);
            if (i === 1) return "one";
            await cx.suspend(d.promise);
            return cx.refuse("bad id");
        });
        await settle();
        expect(t.get()).toBe("one");
        c.set(id, 2);
        expect(t.get()).toBe("one");
        expect(t.is(LOADING)).toBe(true);
        d.resolve();
        await settle();
        expect(t.is(ERROR)).toBe(true);
        expect(t.get().type).toBe(REFUSE);
        expect(t.get().error).toBe("bad id");
    });

    /** README "Task callbacks": what the callback returns is the task's value; c.refuse() there refuses the task. */
    test("a callback task whose onResolve returns c.refuse(): the task is refused", () => {
        const s = signal(1);
        const src = c.compute((cx) => cx.val(s));
        const t = c.task((cx) => cx.suspend(src, (v) => (v < 0 ? cx.refuse("negative") : v)));
        expect(t.get()).toBe(1);
        c.set(s, -1);
        const v = t.get();
        expect(t.is(ERROR)).toBe(true);
        expect(v.type).toBe(REFUSE);
        expect(v.error).toBe("negative");
        c.set(s, 2);
        expect(t.get()).toBe(2);
    });

    /** README "Task callbacks": what a callback throws becomes the task's error. */
    test("a callback task whose onResolve throws: the task holds a PANIC, a reader's handler sees it", () => {
        const s = signal(1);
        const log = [];
        root((r) => {
            const src = r.compute((cx) => cx.val(s));
            const t = r.task((cx) =>
                cx.suspend(src, (v) => {
                    if (v === 2) throw "cb";
                    return v;
                })
            );
            r.effect((cx) => {
                cx.recover((err) => log.push("err " + err.error));
                log.push("v " + cx.val(t));
            });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(log).toEqual(["v 1", "err cb", "v 3"]);
    });

    /** README "Task callbacks": a spawn's onResolve that throws fails the run, which reaches c.recover(). */
    test("a callback spawn whose onResolve throws: its handler is asked once, it survives", () => {
        const s = signal(1);
        const log = [];
        root((r) => {
            const src = r.compute((cx) => cx.val(s));
            r.spawn((cx) => {
                cx.recover((err) => log.push("err " + err.error));
                cx.suspend(src, (v) => {
                    if (v === 2) throw "cb";
                    log.push("v " + v);
                });
            });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(log).toEqual(["v 1", "err cb", "v 3"]);
    });

    /** README "c.refuse()": a task refused synchronously, read by an effect via c.rejected(). */
    test("a sync task that refuses: c.rejected() returns the REFUSE, the effect never throws", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const t = r.task((cx) => (cx.val(s) === 1 ? cx.refuse("r") : cx.val(s)));
            r.effect((cx) => {
                const err = cx.rejected(t);
                log.push(err ? "E " + err.type : "V " + cx.val(t));
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        c.set(s, 2);
        expect(log).toEqual(["V 0", "E " + REFUSE, "V 2"]);
    });

    /** README "Task": a task whose promise rejects at idle: whoever settled it gets nothing back, the reader's root handler takes it. */
    test("a task rejected by a timer, read by an effect under a root handler: handled, no throw anywhere", async () => {
        const log = [];
        let rej;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            const t = r.task((cx) => {
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
            r.effect((cx) => {
                cx.val(t);
            });
        });
        await later(1);
        expect(thrown(() => rej("timer"))).toBe(null);
        expect(log).toEqual(["root timer"]);
    });
});

describe("handlers that act", () => {
    /** README "Recovery": a handler that throws passes what it throws on: a raw value becomes a new PANIC. */
    test("an own handler that throws a raw value: the root handler sees a PANIC holding it", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push(err.type + " " + err.error));
            r.effect((cx) => {
                cx.recover(() => {
                    throw "raw2";
                });
                if (cx.val(s) === 1) throw "first";
            });
        });
        c.set(s, 1);
        expect(log).toEqual([PANIC + " raw2"]);
    });

    /** README "Recovery": what the root's handler throws is what the caller gets. */
    test("a root handler that throws a new Error: the write throws a PANIC holding it, once", () => {
        const s = signal(0);
        const e = new Error("reported");
        root((r) => {
            r.recover(() => {
                throw e;
            });
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "first";
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(e);
        expect(err.inner).toBe(null);
    });

    /** README "Recovery": a root handler may tear the app down with dispose(); nothing is thrown, the cleanups ran. */
    test("a root handler that disposes its own root: the write returns, every cleanup ran once", () => {
        const s = signal(0);
        const log = [];
        let r0;
        root((r) => {
            r0 = r;
            r.cleanup(() => log.push("root cleanup"));
            r.recover(() => {
                r.dispose();
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("a cleanup"));
                if (cx.val(s) === 1) throw "x";
            });
            r.effect((cx) => {
                cx.val(s);
                cx.cleanup(() => log.push("b cleanup"));
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(r0.is(DISPOSED)).toBe(true);
        expect(log.filter((x) => x === "root cleanup").length).toBe(1);
        /** Once for the re-run, once for the failed run's disposal. */
        expect(log.filter((x) => x === "a cleanup").length).toBe(2);
        /** b was queued in the same pass: it still runs once, then is gone (temp5). */
        expect(log.filter((x) => x === "b cleanup").length).toBe(2);
        expect(thrown(() => c.set(s, 2))).toBe(null);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "Recovery": an own handler that disposes its effect has handled it: no throw, its cleanup runs once. */
    test("an own handler that disposes the effect itself: no throw, the effect is gone, its cleanup ran once", () => {
        const s = signal(0);
        const log = [];
        let e;
        root((r) => {
            e = r.effect((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => log.push("cleanup " + v));
                cx.recover(() => cx.dispose());
                if (v === 1) throw "x";
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(e.is(DISPOSED)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual(["cleanup 0", "cleanup 1"]);
    });

    /** README "c.panic()": c.panic() on a root, in its fn, fails root(): it throws a PANIC, the root is disposed. */
    test("a root fn that calls c.panic(): root() throws a PANIC, cleanups ran", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("cleanup"));
                r.panic("no config");
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("no config");
        expect(log).toEqual(["cleanup"]);
    });

    /** README "Fatal errors": c.fatal() ends the tree wherever it's called from, a compute that closed over an owner's c included. */
    test("a compute that calls its root's c.fatal() on a write: the write throws FATAL, the root is disposed", () => {
        const s = signal(0);
        const log = [];
        let r0;
        root((r) => {
            r0 = r;
            r.cleanup(() => log.push("cleanup"));
            const d = r.compute((cx) => {
                if (cx.val(s) === 1) r.fatal("from compute");
                return cx.val(s);
            });
            r.effect((cx) => {
                cx.val(d);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("from compute");
        expect(r0.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("async: handlers, finalizers and deferred deps", () => {
    /** README "c.finalize()": a spawn's finalizer that throws after a successful await fails the run; its own handler takes it. */
    test("a spawn's finalizer that throws after its run succeeded: the own handler sees a PANIC, the spawn lives on", async () => {
        const s = signal(0);
        const log = [];
        let sp;
        root((r) => {
            sp = r.spawn(async (cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("rec " + err.error));
                cx.finalize(() => {
                    log.push("fin " + v);
                    if (v === 0) throw "fin0";
                });
                await cx.suspend(tick());
                log.push("done " + v);
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["done 0", "fin 0", "rec fin0", "done 1", "fin 1"]);
        expect(sp.is(DISPOSED)).toBe(false);
    });

    /** README "c.defer()" + "Recovery": a deferred dep that changed during a run that failed and was handled re-runs it. */
    test("a spawn with a deferred dep fails after an await, own handler takes it, the dep changed meanwhile: it re-runs", async () => {
        const token = signal("t1");
        const log = [];
        const d = deferred();
        root((r) => {
            r.spawn(async (cx) => {
                const t = cx.defer(token);
                cx.recover((err) => log.push("rec " + err.error));
                if (t === "t1") {
                    await cx.suspend(d.promise);
                    throw "expired";
                }
                log.push("ok " + t);
            });
        });
        c.set(token, "t2");
        d.resolve();
        await settle();
        expect(log).toEqual(["rec expired", "ok t2"]);
    });

    /** README "c.defer()": a task whose run failed and whose deferred dep changed during it runs again. */
    test("a task with a deferred dep that fails after an await while the dep changed: it re-runs and succeeds", async () => {
        const token = signal("t1");
        const d = deferred();
        const t = c.task(async (cx) => {
            const tok = cx.defer(token);
            if (tok === "t1") {
                await cx.suspend(d.promise);
                throw "expired";
            }
            return "ok " + tok;
        });
        c.set(token, "t2");
        d.resolve();
        await settle();
        expect(t.get()).toBe("ok t2");
    });

    /** README "Callback": a reject before the fn returns fails the run as a throw would; in a re-run c.recover() gets it. */
    test("a callback spawn rejecting synchronously in a re-run: its own handler gets a PANIC", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.spawn((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("rec " + err.type + " " + err.error));
                cx.suspend((res, rej) => {
                    if (v === 1) rej("sync reject");
                    else res();
                });
                log.push("after " + v);
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["after 0", "after 1", "rec " + PANIC + " sync reject", "after 2"]);
    });

    /** README "Callback": in the first run, a synchronous reject reaches the creator's owner chain; a root handler takes it. */
    test("a callback spawn rejecting synchronously at creation under a root handler: root() returns, the handler is asked once", () => {
        const log = [];
        const err = thrown(() =>
            root((r) => {
                r.recover((err) => log.push("root " + err.error));
                r.spawn((cx) => {
                    cx.suspend((res, rej) => rej("at once"));
                });
            })
        );
        expect(err).toBe(null);
        expect(log).toEqual(["root at once"]);
    });

    /** README "Callback": a callback task rejecting synchronously holds a PANIC. */
    test("a callback task rejecting synchronously holds a PANIC with the value", () => {
        const t = c.task((cx) => {
            cx.suspend((res, rej) => rej("nope"));
        });
        expect(t.is(ERROR)).toBe(true);
        expect(t.get().type).toBe(PANIC);
        expect(t.get().error).toBe("nope");
    });

    /** README "Recovery": two spawns failing in the same tick each go to their own handler once. */
    test("two spawns failing on the same promise: each own handler is asked once", async () => {
        const log = [];
        const d = deferred();
        root((r) => {
            r.recover(() => log.push("root"));
            r.spawn(async (cx) => {
                cx.recover((err) => log.push("a " + err.error));
                await cx.suspend(d.promise);
            });
            r.spawn(async (cx) => {
                cx.recover((err) => log.push("b " + err.error));
                await cx.suspend(d.promise);
            });
        });
        d.reject("shared");
        await settle();
        expect(log).toEqual(["a shared", "b shared"]);
    });

    /** README "c.panic()": a spawn's fn that returns a rejected promise (not async) fails its run with a PANIC. */
    test("a spawn whose sync fn returns a rejected promise: its own handler sees a PANIC", async () => {
        const log = [];
        root((r) => {
            r.spawn((cx) => {
                cx.recover((err) => log.push(err.type + " " + err.error));
                return Promise.reject("returned");
            });
        });
        await settle();
        expect(log).toEqual([PANIC + " returned"]);
    });

    /** README "Recovery": a spawn's c.panic() after an await is handled by its own handler; the spawn re-runs later. */
    test("a spawn's c.panic() after an await when the response is bad: own handler, then a good run", async () => {
        const status = signal(500);
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                const st = cx.val(status);
                cx.recover((err) => log.push("rec " + err.error));
                await cx.suspend(tick());
                if (st !== 200) cx.panic("Server returned " + st);
                log.push("ok");
            });
        });
        await settle();
        c.set(status, 200);
        await settle();
        expect(log).toEqual(["rec Server returned 500", "ok"]);
    });

    /** README "Stale activation safety": a waiter on a task disposed by its owner's re-run gets a PANIC, its handler takes it, it re-runs fine later. */
    test("a spawn awaiting a task in another effect that re-runs: the handler gets the disposal PANIC, nothing is thrown", async () => {
        const route = signal(1);
        const log = [];
        let current = null;
        root((r) => {
            r.effect((cx) => {
                const id = cx.val(route);
                current = cx.task(async (cx2) => {
                    await cx2.suspend(new Promise(() => {}));
                    return id;
                });
            });
            r.spawn(async (cx) => {
                cx.recover((err) => log.push("rec " + err.type));
                await cx.suspend(current);
                log.push("resumed");
            });
        });
        expect(thrown(() => c.set(route, 2))).toBe(null);
        await settle();
        expect(log).toEqual(["rec " + PANIC]);
    });
});

describe("questions", () => {
    /** UNSURE: a flush error thrown into a continuation by its c.set() was declined by the shared root's handler already; should that handler be asked again when the continuation fails with it? (docs/1.0-api.md §4 says a Defect thrown back in becomes a PANIC, but the creation path avoids re-asking owners through UNHANDLED.) */
    test("a continuation's c.set() fails a sibling unhandled: the shared root handler is asked once", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push("unhandled " + e.error));
            const s = signal(0);
            root((r) => {
                r.recover((err) => { seen.push("root " + err.error); throw err; });
                r.effect((cx) => { if (cx.val(s) === 1) throw "eff"; });
                r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    cx.set(s, 1);
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual(["root eff", "unhandled eff"]);
    });
});

describe("engine health after an unhandled error in a settle", () => {
    /** FIXED 2026-11-22, was BUG: a task's settle whose flush throws skips the re-run its changed deferred dep asked for. Root cause: src/internal.js:3150 ComputeProto._settle calls flush() before the `stale` re-run block (3158); a flush that throws an unhandled reader error unwinds past it, so the task keeps the value it computed from the old dep. README "c.defer()": "If it changed during the fetch, the task re-runs." */
    test("a task whose deferred dep changed during its load, read by an effect that fails unhandled on the value: the task still re-runs", () => {
        const out = runIsolated(`
            const log = [];
            process.on("unhandledRejection", (e) => log.push("unhandled " + e.error));
            const token = signal("t1");
            let release;
            const t = c.task(async (cx) => {
                const tok = cx.defer(token);
                log.push("run " + tok);
                if (tok === "t1") await cx.suspend(new Promise((r) => (release = r)));
                return tok;
            });
            root((r) => {
                r.effect((cx) => {
                    if (cx.val(t) === "t1") throw "reader fails";
                });
            });
            c.set(token, "t2");
            release();
            setTimeout(() => { log.push("final " + t.get()); console.log(JSON.stringify(log)); }, 20);
        `);
        /** Whether the re-run comes before or after the rejection is not the point. */
        expect(out.slice().sort()).toEqual(["final t2", "run t1", "run t2", "unhandled reader fails"]);
    });
});

describe("async teardown on a re-run", () => {
    /** README "c.cleanup()": on a re-run, a cleanup's error goes to the handlers of the run it belonged to; handled, the node re-runs. */
    test("a spawn in flight whose cleanup throws when it re-runs: the old run's handler takes it, the new run goes on", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn(async (cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("rec" + v + " " + err.error));
                cx.cleanup(() => {
                    if (v === 0) throw "cleanup0";
                });
                await cx.suspend(tick());
                log.push("done " + v);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        await settle();
        expect(log).toEqual(["rec0 cleanup0", "done 1"]);
    });

    /** README "c.finalize()": a re-run that interrupts an activation in flight runs its finalizers; one that throws goes to that run's handlers. */
    test("a spawn in flight whose finalizer throws when a re-run interrupts it: the old run's handler takes it, the new run goes on", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn(async (cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("rec" + v + " " + err.error));
                cx.finalize(() => {
                    log.push("fin " + v);
                    if (v === 0) throw "fin0";
                });
                await cx.suspend(tick());
                log.push("done " + v);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        await settle();
        expect(log).toEqual(["fin 0", "rec0 fin0", "done 1", "fin 1"]);
    });

    /** README "c.cleanup()": on dispose, a cleanup's error goes to the node's own handlers: a root's handler takes its own cleanup's. */
    test("a root's own handler takes its own cleanup's error on dispose(): dispose() returns", () => {
        const log = [];
        const r = root((r) => {
            r.recover((err) => log.push("took " + err.error));
            r.cleanup(() => {
                throw "own";
            });
        });
        expect(thrown(() => r.dispose())).toBe(null);
        expect(log).toEqual(["took own"]);
    });
});

describe("more shapes of ordinary usage", () => {
    /** README "Task callbacks": onReject gets the anod Defect; returning c.refuse(it) keeps that very Defect. */
    test("a callback task whose onReject returns c.refuse(err): the task holds the source's very Defect", () => {
        const s = signal(0);
        const src = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("bad") : "good"));
        const t = c.task((cx) => cx.suspend(src, (v) => v, (e) => cx.refuse(e)));
        expect(t.get()).toBe("good");
        c.set(s, 1);
        const v = t.get();
        expect(v).toBe(src.get());
        expect(t.is(ERROR)).toBe(true);
    });

    /** README "c.panic()": "Cycle detected" is a PANIC; a compute cycle reaches an effect's handler as one. */
    test("two computes reading each other: the reader's handler sees a PANIC holding a Cycle Error", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            let b;
            const a = r.compute((cx) => (cx.val(s) === 1 ? cx.val(b) : 0));
            b = r.compute((cx) => cx.val(a));
            r.effect((cx) => {
                cx.recover((err) => log.push(err.type + " " + (err.error instanceof Error ? err.error.message : err.error)));
                cx.val(b);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(log).toEqual([PANIC + " Cycle detected"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "c.refresh()": an effect refreshed at idle that fails, no handler: refresh() throws it. */
    test("refresh() of an effect at idle that fails unhandled: refresh() throws the PANIC", () => {
        let n = 0;
        let e;
        root((r) => {
            e = r.effect(() => {
                if (n++ === 1) throw "refreshed";
            });
        });
        const err = thrown(() => e.refresh());
        expect(err.error).toBe("refreshed");
        expect(e.is(DISPOSED)).toBe(true);
    });

    /** README "Signal": notify() runs every reader; one failing unhandled makes notify() throw. */
    test("notify() of a signal whose reader fails unhandled: notify() throws, the other reader ran", () => {
        const s = signal({ n: 0 }, false);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s).n === 1) throw "n1";
            });
            r.effect((cx) => {
                log.push(cx.val(s).n);
            });
        });
        s.get().n = 1;
        const err = thrown(() => s.notify());
        expect(err.error).toBe("n1");
        expect(log).toEqual([0, 1]);
    });

    /** README "Recovery": an error in a compute read by effects in two trees goes to each tree's handlers, the same Defect. */
    test("a failing compute read by effects in two roots: each root handler gets the same Defect once", () => {
        const s = signal(0);
        const seen = [];
        const comp = c.compute((cx) => {
            if (cx.val(s) === 1) throw "shared";
            return 0;
        });
        root((r) => {
            r.recover((err) => seen.push(["A", err]));
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        root((r) => {
            r.recover((err) => seen.push(["B", err]));
            r.effect((cx) => {
                cx.val(comp);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(seen.map((x) => x[0])).toEqual(["A", "B"]);
        expect(seen[0][1]).toBe(seen[1][1]);
        expect(seen[0][1]).toBe(comp.get());
    });

    /** README "What the caller gets": three unhandled failures of one write: one Defect, main the first, inner the rest in order, flat. */
    test("three effects failing on one write: one Defect, inner holds the other two in order", () => {
        const s = signal(0);
        root((r) => {
            for (const name of ["a", "b", "c"]) {
                r.effect((cx) => {
                    if (cx.val(s) === 1) throw name;
                });
            }
        });
        const err = thrown(() => c.set(s, 1));
        expect(errorsOf(err)).toEqual(["a", "b", "c"]);
        expect(err.inner.every((e) => e.inner === null)).toBe(true);
    });

    /** README "Recovery": a spawn's c.val() after an await of a compute that failed meanwhile throws its Defect; the handler sees a PANIC. */
    test("a spawn reading c.rejected() after an await: it sees the error without throwing and finishes", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            const comp = r.compute((cx) => (cx.val(s) === 1 ? cx.refuse("late") : 0));
            r.spawn(async (cx) => {
                await cx.suspend(tick());
                const err = cx.rejected(comp);
                log.push(err ? "err " + err.error : "ok");
            });
            c.set(s, 1);
        });
        await settle();
        expect(log).toEqual(["err late"]);
    });

    /** README "c.recover()": a handler registered in a root fn sees errors of effects created later by a kept root context at idle. */
    test("an effect created later through the root handle that fails at creation: the root handler takes it, nothing thrown", () => {
        const log = [];
        const r = root((r) => {
            r.recover((err) => log.push("root " + err.error));
        });
        expect(
            thrown(() =>
                r.effect(() => {
                    throw "late child";
                })
            )
        ).toBe(null);
        expect(log).toEqual(["root late child"]);
    });

    /** README "Batching" + "What the caller gets": a batch that disposes a root whose cleanup throws: the batch throws it after the fn. */
    test("dispose() of a root inside a batch whose cleanup throws: the batch throws a PANIC holding it", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => {
                throw "cleanup";
            });
        });
        const err = thrown(() =>
            batch(() => {
                r.dispose();
                log.push("after dispose");
            })
        );
        expect(log).toEqual(["after dispose"]);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("cleanup");
    });
});

describe("shielded runs that fail", () => {
    /** README "c.shield()" + "Recovery": a shielded run that fails and is handled by its own handler replays the change that waited. */
    test("a shielded spawn whose dep changed mid-flight fails, own handler takes it: the waiting re-run follows", async () => {
        const s = signal(0);
        const log = [];
        const ds = [deferred(), deferred()];
        root((r) => {
            r.spawn(async (cx) => {
                cx.shield();
                const v = cx.val(s);
                cx.recover((err) => log.push("rec " + err.error));
                await cx.suspend(ds[v].promise);
                log.push("done " + v);
            });
        });
        c.set(s, 1);
        ds[0].reject("write failed");
        await settle();
        ds[1].resolve();
        await settle();
        expect(log).toEqual(["rec write failed", "done 1"]);
    });

    /** README "c.shield()": disposal waits for the shielded run; it fails, its handler rolls back, then the disposal completes. */
    test("a shielded spawn whose root is disposed mid-flight fails, own handler takes it: the root is then disposed, nothing thrown", async () => {
        const log = [];
        const d = deferred();
        const r = root((r) => {
            r.cleanup(() => log.push("root cleanup"));
            r.spawn(async (cx) => {
                cx.shield();
                cx.finalize(() => log.push("fin"));
                cx.recover((err) => log.push("rolled back " + err.error));
                await cx.suspend(d.promise);
                log.push("committed");
            });
        });
        r.dispose();
        expect(r.is(DISPOSED)).toBe(false);
        d.reject("dup key");
        await settle();
        expect(log).toEqual(["fin", "rolled back dup key", "root cleanup"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    /** README "c.shield()" + "Recovery": unhandled by its own handler, a shielded run's error goes to its owner; the owner's handler takes it. */
    test("a shielded spawn failing with only the root handling: the root handler is asked once, the spawn is disposed", async () => {
        const log = [];
        const d = deferred();
        let sp;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            sp = r.spawn(async (cx) => {
                cx.shield();
                await cx.suspend(d.promise);
            });
        });
        d.reject("x");
        await settle();
        expect(log).toEqual(["root x"]);
        expect(sp.is(DISPOSED)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });
});

describe("lists of children", () => {
    /** README "Recovery": a row failing at creation under the list's handler is disposed; the list goes on and re-renders fine. */
    test("a list effect whose bad row fails at creation: the other rows render, a re-render runs each cleanup once", () => {
        const items = signal([1, 2, 3]);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.recover((err) => log.push("row failed " + err.error));
                for (const it of cx.val(items)) {
                    cx.effect((row) => {
                        row.cleanup(() => log.push("cleanup " + it));
                        if (it === 2) throw it;
                        log.push("row " + it);
                    });
                }
            });
        });
        c.set(items, [4]);
        expect(log).toEqual([
            "row 1",
            /** The owners are asked, then the failed row is disposed (endRun doc). */
            "row failed 2",
            "cleanup 2",
            "row 3",
            "cleanup 3",
            "cleanup 1",
            "row 4"
        ]);
    });

    /** README "Recovery": a row failing on a later write is handled by the list's handler and disposed; its siblings live on. */
    test("a row failing on a later write: the list's handler takes it, the list does not re-run, siblings keep updating", () => {
        const items = signal([1, 2]);
        const tick2 = signal(0);
        const log = [];
        let listRuns = 0;
        root((r) => {
            r.effect((cx) => {
                listRuns++;
                cx.recover((err) => log.push("took " + err.error));
                for (const it of cx.val(items)) {
                    cx.effect((row) => {
                        const t = row.val(tick2);
                        if (it === 2 && t === 1) throw "row2";
                        log.push(it + ":" + t);
                    });
                }
            });
        });
        c.set(tick2, 1);
        c.set(tick2, 2);
        expect(listRuns).toBe(1);
        expect(log).toEqual(["1:0", "2:0", "1:1", "took row2", "1:2"]);
    });
});

describe("questions about c.set() updaters", () => {
    /** UNSURE: docs say an updater that throws "at idle" throws its own value, and one "during a flush or a batch" a PANIC. c.set() in an async continuation is at idle but runs "as a transaction" (contextSet doc). Which one applies? Today: a PANIC in a continuation, the raw value from an event handler on the same kept context. */
    test("c.set(s, updater) in a spawn's continuation whose updater throws: the continuation catches the raw value", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                await cx.suspend(tick());
                try {
                    cx.set(s, () => {
                        throw "upd";
                    });
                } catch (e) {
                    log.push(e);
                }
            });
        });
        await settle();
        expect(log).toEqual(["upd"]);
        expect(s.get()).toBe(0);
    });
});

describe("a creation error the creator catches in a flush", () => {
    /** FIXED 2026-11-22, was EDGE: an effect that catches its child's creation error in a flush leaves UNHANDLED set until the flush ends; a sibling failing later in the same flush with the same Defect skips the root handler that declined the first. Root cause: src/internal.js:4786 checkRecover() starts each owner in UNHANDLED_OWNERS at its old handler count whenever error === UNHANDLED; failStart (7222) sets it, and only the creator's endRun (7268) or the end of the flush (7541) clears it, so a creator that catches leaves it live for unrelated failures. Same when a batch fn catches it and nothing is queued (no flush runs to clear it). README "Recovery": a handler that throws passes the error on to the owner above; each failure asks its owners. Variant of the temp5 bug, whose idle path was fixed. */
    test("a parent that catches its child's creation error, then a sibling fails with the same Defect in that flush: the root handler is asked for both", () => {
        const t = signal(0);
        const bad = c.compute(() => {
            throw "broken";
        });
        const log = [];
        root((r) => {
            r.recover((err) => {
                log.push("root " + err.error);
                throw err;
            });
            r.effect((cx) => {
                if (cx.val(t) === 1) {
                    try {
                        cx.effect((c2) => {
                            c2.val(bad);
                        });
                    } catch (e) {
                        log.push("caught");
                    }
                }
            });
            r.effect((cx) => {
                if (cx.val(t) === 1) cx.val(bad);
            });
        });
        const err = thrown(() => c.set(t, 1));
        expect(err.error).toBe("broken");
        expect(log).toEqual(["root broken", "caught", "root broken"]);
    });
});

describe("disposing single nodes", () => {
    /** README "c.cleanup()": on dispose, a cleanup's error goes to the node's own handlers, then its owners'. */
    test("dispose() of one effect whose cleanup throws, the root handles: dispose() returns, the root handler is asked once", () => {
        const log = [];
        let e;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            e = r.effect((cx) => {
                cx.cleanup(() => {
                    throw "eff cleanup";
                });
            });
        });
        expect(thrown(() => e.dispose())).toBe(null);
        expect(log).toEqual(["root eff cleanup"]);
        expect(thrown(() => e.dispose())).toBe(null);
        expect(log.length).toBe(1);
    });

    /** README "c.cleanup()": a compute disposed with its owner sends its cleanup error to the owner's handlers. */
    test("dispose() of a root whose compute's cleanup throws: the root handler takes it, dispose() returns", () => {
        const log = [];
        const r = root((r) => {
            r.recover((err) => log.push("root " + err.error));
            const d = r.compute((cx) => {
                cx.cleanup(() => {
                    throw "compute cleanup";
                });
                return 1;
            });
            d.get();
        });
        expect(thrown(() => r.dispose())).toBe(null);
        expect(log).toEqual(["root compute cleanup"]);
    });

    /** README "c.cleanup()": a compute disposed on its own throws its cleanup's error from dispose(). */
    test("dispose() of an owned compute on its own whose cleanup throws: dispose() throws, the root handler is not asked", () => {
        const log = [];
        let d;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            d = r.compute((cx) => {
                cx.cleanup(() => {
                    throw "alone";
                });
                return 1;
            });
            d.get();
        });
        const err = thrown(() => d.dispose());
        expect(err.error).toBe("alone");
        expect(log).toEqual([]);
    });
});

describe("identity through awaits", () => {
    /** README: a Defect keeps its identity through awaits and owner chains: a spawn failing on an awaited PANIC task hands its handler that very Defect. */
    test("a spawn awaiting a task that panicked: the handler gets the task's very Defect", async () => {
        const log = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                throw new Error("task broke");
            });
            r.spawn(async (cx) => {
                cx.recover((err) => log.push(err === t.get(), err.type));
                await cx.suspend(t);
            });
        });
        await settle();
        expect(log).toEqual([true, PANIC]);
    });

    /** README "Recovery": an effect reading a panicked task gets the very Defect through c.val(). */
    test("an effect reading a task that panicked through c.val(): the handler gets the task's very Defect", async () => {
        const log = [];
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                throw "tb";
            });
            r.effect((cx) => {
                cx.recover((err) => log.push(err === t.get()));
                cx.val(t);
            });
        });
        await settle();
        expect(log).toEqual([true]);
    });
});

describe("the guard's hold window", () => {
    /** FIXED 2026-11-22, was EDGE: a continuation the guard let through runs as current while a re-run waits for it, and throws: its error is dropped, no handler is asked. Root cause: src/internal.js:5574 settleIf() drops a failure whose run is no longer current; the run's end is seen through the fn's promise (resolvePromise, 5662), whose rejection reaction runs after releaseHold() (6774) has let the waiting re-run through, so by then the run is stale. README "c.suspend()": "A continuation that the guard lets through runs as current ... A re-run or disposal they cause waits until the continuation's synchronous code has run"; docs/1.0-api.md §4 "No error is dropped". */
    test("a held continuation that throws while a re-run waits: its own handler is asked", async () => {
        const s = signal(0);
        const log = [];
        let res, resQ;
        const q = new Promise((r) => (resQ = r));
        /** A job queued after the guard's check, before the continuation: it writes the spawn's dep. */
        q.then(() => c.set(s, 1));
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn(async (cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("own" + v + " " + err.error));
                if (v === 0) {
                    await cx.suspend(new Promise((r) => (res = r)));
                    log.push("continued");
                    throw "continuation failed";
                }
                log.push("rerun " + v);
            });
        });
        res();
        resQ();
        await later(5);
        expect(log).toEqual(["continued", "own0 continuation failed", "rerun 1"]);
    });
});

describe("retry and fallback patterns", () => {
    /** README "c.refresh()" + "Recovery": a spawn's handler that retries with c.refresh() runs it again; it succeeds on the third try. */
    test("a spawn whose own handler retries with c.refresh(): three attempts, then the data", async () => {
        let attempts = 0;
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                const n = ++attempts;
                cx.recover((err) => {
                    log.push("retry after " + err.error);
                    cx.refresh();
                });
                const v = await cx.suspend(n < 3 ? Promise.reject("fail" + n) : Promise.resolve("data"));
                log.push(v);
            });
        });
        await later(5);
        expect(log).toEqual(["retry after fail1", "retry after fail2", "data"]);
        expect(attempts).toBe(3);
    });

    /** README "c.refresh()" + "Recovery": a sync effect's handler that refreshes it once runs it again in the same flush. */
    test("a sync effect whose own handler refreshes it once: it runs again in the same write", () => {
        const s = signal(0);
        const log = [];
        let failedOnce = false;
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover(() => {
                    log.push("retry");
                    cx.refresh();
                });
                if (v === 1 && !failedOnce) {
                    failedOnce = true;
                    throw "flaky";
                }
                log.push("ok " + v);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
        expect(log).toEqual(["ok 0", "retry", "ok 1"]);
    });

    /** README "c.refresh()": a task whose reader's handler retries with task.refresh() loads again and the reader sees the data. */
    test("a task refreshed from a reader's handler after it failed: the reader gets the data", async () => {
        let n = 0;
        const log = [];
        root((r) => {
            const t = r.task(async (cx) => {
                const i = ++n;
                await cx.suspend(tick());
                if (i === 1) throw "first load failed";
                return "loaded " + i;
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    log.push("err " + err.error);
                    t.refresh();
                });
                if (cx.pending(t)) return;
                log.push(cx.val(t));
            });
        });
        await later(5);
        expect(log).toEqual(["err first load failed", "loaded 2"]);
    });

    /** README "c.suspend([..])": an array await with a rejecting promise fails the run; the own handler gets a PANIC with its value. */
    test("a spawn awaiting [task, promise] where the promise rejects: the handler gets a PANIC with that value", async () => {
        const log = [];
        root((r) => {
            const t = r.task(async (cx) => {
                await cx.suspend(tick());
                return 1;
            });
            r.spawn(async (cx) => {
                cx.recover((err) => log.push(err.type + " " + err.error));
                await cx.suspend([t, Promise.reject("p failed")]);
                log.push("resumed");
            });
        });
        await later(5);
        expect(log).toEqual([PANIC + " p failed"]);
    });

    /** README "Recovery": a write in a root fn that fails an earlier effect: the root handler takes it, the write returns, the fn goes on. */
    test("a root fn that writes a signal its earlier effect fails on: the root handler takes it and the fn goes on", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.effect((cx) => {
                if (cx.val(s) === 1) throw "eff";
            });
            c.set(s, 1);
            log.push("fn goes on");
        });
        /** Changed 2026-11-23 (snapshot): the root fn is a run; its write lands when it returns, and the handler takes the error then. */
        expect(log).toEqual(["fn goes on", "root eff"]);
    });
});

describe("c.fatal() from outside a run", () => {
    /** README "Fatal errors": the FATAL goes to the caller of c.fatal() itself when nothing was running. */
    test("an event handler calling a kept root's c.fatal(): the call throws FATAL, the tree is gone", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => log.push("cleanup"));
        });
        const err = thrown(() => r.fatal("logout"));
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("logout");
        expect(r.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["cleanup"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    /** README "Fatal errors": inside a batch, the batch throws the FATAL once its fn has unwound. */
    test("a batch fn calling a kept root's c.fatal(): batch() throws the FATAL, writes made before it land", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("other " + cx.val(s));
            });
        });
        const r = root((r) => {
            r.cleanup(() => log.push("cleanup"));
        });
        const err = thrown(() =>
            batch(() => {
                c.set(s, 1);
                r.fatal("in batch");
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(r.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["other 0", "cleanup", "other 1"]);
    });

    /** README "Fatal errors": a compute that closed over an owner's c ends the tree; pulled at idle, get() throws the FATAL. */
    test("compute.get() at idle whose fn calls its root's c.fatal(): get() throws the FATAL", () => {
        const log = [];
        let d;
        const r = root((r) => {
            r.cleanup(() => log.push("cleanup"));
            d = r.compute(() => {
                if (log.length === 0 && d !== void 0) r.fatal("pulled");
                return 1;
            });
        });
        d.refresh();
        const err = thrown(() => d.get());
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("pulled");
        expect(r.is(DISPOSED)).toBe(true);
    });
});

describe("handlers belong to one run", () => {
    /** README "c.cleanup()"/"Recovery": recover handlers are the run's; a handler registered only in an earlier run does not take a later run's error. */
    test("a handler registered only in the first run: the second run's failure goes to the root", () => {
        const s = signal(0);
        const log = [];
        let e;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            e = r.effect((cx) => {
                const v = cx.val(s);
                if (v === 0) cx.recover(() => log.push("stale handler"));
                if (v === 1) throw "second run";
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["root second run"]);
        expect(e.is(DISPOSED)).toBe(true);
    });

    /** Same rule after an await. */
    test("a spawn whose handler was registered only in its first run: a later run failing after an await goes to the root", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn(async (cx) => {
                const v = cx.val(s);
                if (v === 0) cx.recover(() => log.push("stale handler"));
                await cx.suspend(tick());
                if (v === 1) throw "later run";
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["root later run"]);
    });

    /** README "c.cleanup()": a cleanup error on re-run goes to the handlers of the run the cleanup belonged to, not the new run's. */
    test("a cleanup error on re-run goes to the old run's handler, not to one the new run registers", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                const v = cx.val(s);
                cx.recover((err) => log.push("run" + v + " took " + err.error));
                cx.cleanup(() => {
                    throw "cleanup of run" + v;
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0 took cleanup of run0"]);
    });
});

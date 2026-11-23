import { describe, test, expect } from "#test-runner";
import { signal, root, batch, c, DISPOSED, ERROR, PANIC } from "#anod";

describe("the controller is aborted before cleanups run", () => {
    test("compute re-run", () => {
        const s = signal(0);
        const seen = [];
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            const signal = cx.controller().signal;
            cx.cleanup(() => seen.push(signal.aborted));
            return v;
        });
        comp.get();
        c.set(s, 1);
        comp.get();
        expect(seen).toEqual([true]);
    });

    test("compute dispose", () => {
        const seen = [];
        const comp = c.compute((cx) => {
            const signal = cx.controller().signal;
            cx.cleanup(() => seen.push(signal.aborted));
            return 1;
        });
        comp.get();
        comp.dispose();
        expect(seen).toEqual([true]);
    });

    test("effect re-run", () => {
        const s = signal(0);
        const seen = [];
        c.effect((cx) => {
            cx.val(s);
            const signal = cx.controller().signal;
            cx.cleanup(() => seen.push(signal.aborted));
        });
        c.set(s, 1);
        expect(seen).toEqual([true]);
    });

    test("effect dispose, for its own cleanups and its children's", () => {
        const seen = [];
        const e = c.effect((cx) => {
            const signal = cx.controller().signal;
            cx.cleanup(() => seen.push("own:" + signal.aborted));
            cx.effect((cx2) => {
                cx2.cleanup(() => seen.push("child:" + signal.aborted));
            });
        });
        e.dispose();
        expect(seen).toEqual(["child:true", "own:true"]);
    });
});

describe("teardown runs abort, then finalize, then children, then cleanups", () => {
    function inflight(s, log) {
        /** A callback suspend that never resolves keeps the run in
         *  flight, so its finalizers are still pending. */
        return c.spawn((cx) => {
            const v = cx.val(s);
            cx.controller().signal.addEventListener("abort", () => log.push("abort" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            cx.finalize(() => log.push("finalize" + v));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child" + v));
            });
            cx.suspend(() => {});
        });
    }

    test("re-run of a run still in flight", () => {
        const s = signal(0);
        const log = [];
        inflight(s, log);
        c.set(s, 1);
        expect(log).toEqual(["abort0", "finalize0", "child0", "cleanup0"]);
    });

    test("dispose of a run still in flight", () => {
        const s = signal(0);
        const log = [];
        const e = inflight(s, log);
        e.dispose();
        expect(log).toEqual(["abort0", "finalize0", "child0", "cleanup0"]);
    });

    test("a compute aborts before its cleanups, on re-run and dispose", () => {
        const s = signal(0);
        const log = [];
        const comp = c.compute((cx) => {
            const v = cx.val(s);
            cx.controller().signal.addEventListener("abort", () => log.push("abort" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            return v;
        });
        comp.get();
        c.set(s, 1);
        comp.get();
        comp.dispose();
        expect(log).toEqual(["abort0", "cleanup0", "abort1", "cleanup1"]);
    });
});

describe("a cleanup error is a PANIC, raised once the teardown has finished", () => {
    test("every cleanup still runs, in reverse order, and the first error is raised", () => {
        const s = signal(0);
        const log = [];
        c.effect((cx) => {
            cx.val(s);
            cx.cleanup(() => log.push(1));
            cx.cleanup(() => {
                log.push(2);
                throw new Error("second");
            });
            cx.cleanup(() => {
                log.push(3);
                throw new Error("first");
            });
        });
        let caught = null;
        try {
            c.set(s, 1);
        } catch (err) {
            caught = err;
        }
        expect(log).toEqual([3, 2, 1]);
        expect(caught.type).toBe(PANIC);
        expect(caught.error.message).toBe("first");
    });

    test("a compute's re-run fails before its fn, and the next change runs it again", () => {
        const s = signal(0);
        let runs = 0;
        const comp = c.compute((cx) => {
            runs++;
            const v = cx.val(s);
            if (v === 0) {
                cx.cleanup(() => {
                    throw new Error("boom");
                });
            }
            return v * 10;
        });
        expect(comp.get()).toBe(0);
        c.set(s, 1);
        expect(comp.get().type).toBe(PANIC);
        expect(comp.is(ERROR)).toBe(true);
        expect(comp.get().error.message).toBe("boom");
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(comp.get()).toBe(20);
        expect(runs).toBe(2);
    });

    test("an effect's own recover handler catches the first, the writer gets the second, and the effect re-runs", () => {
        const s = signal(0);
        const caught = [];
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            const v = cx.val(s);
            cx.recover((err) => {
                caught.push(v + ": " + err.error.message);
            });
            cx.cleanup(() => {
                throw new Error("own " + v);
            });
            cx.effect((cx2) => {
                cx2.cleanup(() => {
                    throw new Error("child " + v);
                });
            });
        });
        let thrown = null;
        try {
            c.set(s, 1);
        } catch (err) {
            thrown = err;
        }
        expect(runs).toBe(2);
        expect(caught).toEqual(["0: child 0"]);
        expect(e.is(DISPOSED)).toBe(false);
        /** The second error of the teardown asks no handler: the writer gets it. */
        expect(thrown.type).toBe(PANIC);
        expect(thrown.error.message).toBe("own 0");
        expect(thrown.inner).toBe(null);
    });

    test("an owner's handler gets what the effect's own handlers pass on, and the effect is disposed", () => {
        const s = signal(0);
        const caught = [];
        let runs = 0;
        let e;
        root((r) => {
            r.recover((err) => {
                caught.push("root: " + err.error.message);
            });
            e = r.effect((cx) => {
                runs++;
                cx.val(s);
                cx.recover((err) => {
                    caught.push("own: " + err.error.message);
                    throw err;
                });
                cx.cleanup(() => {
                    throw new Error("boom");
                });
            });
        });
        c.set(s, 1);
        expect(caught).toEqual(["own: boom", "root: boom"]);
        expect(runs).toBe(1);
        expect(e.is(DISPOSED)).toBe(true);
    });

    test("an unhandled one reaches the writer", () => {
        const s = signal(0);
        c.effect((cx) => {
            cx.val(s);
            cx.cleanup(() => {
                throw new Error("boom");
            });
        });
        expect(() => c.set(s, 1)).toThrow();
    });

    test("dispose() finishes the disposal, then throws what no handler took", () => {
        const log = [];
        const r = root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("child");
                    throw new Error("boom");
                });
            });
        });
        let caught = null;
        try {
            r.dispose();
        } catch (err) {
            caught = err;
        }
        expect(log).toEqual(["child", "root"]);
        expect(r.is(DISPOSED)).toBe(true);
        expect(caught.type).toBe(PANIC);
        expect(caught.error.message).toBe("boom");
    });

    test("a disposed root's own handler takes its children's errors", () => {
        const caught = [];
        const r = root((r) => {
            r.recover((err) => {
                caught.push(err.error.message);
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw new Error("boom");
                });
            });
        });
        expect(() => r.dispose()).not.toThrow();
        expect(caught).toEqual(["boom"]);
    });


    test("a failed first run keeps its own error when teardown throws", () => {
        let caught = null;
        try {
            c.effect((cx) => {
                cx.cleanup(() => {
                    throw new Error("cleanup");
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        throw new Error("child cleanup");
                    });
                });
                throw new Error("run");
            });
        } catch (err) {
            caught = err;
        }
        expect(caught.type).toBe(PANIC);
        expect(caught.error.message).toBe("run");
    });

    test("a failed re-run keeps its own error when its teardown throws, and the writer gets the teardown's", () => {
        const s = signal(0);
        const caught = [];
        root((r) => {
            r.recover((err) => {
                caught.push(err.error.message);
            });
            r.effect((cx) => {
                const v = cx.val(s);
                cx.cleanup(() => {
                    if (v === 1) {
                        throw new Error("cleanup");
                    }
                });
                if (v === 1) {
                    throw new Error("run");
                }
            });
        });
        let thrown = null;
        try {
            c.set(s, 1);
        } catch (err) {
            thrown = err;
        }
        expect(caught).toEqual(["run"]);
        /** The cleanup of a node that failed already asks no handler: the writer gets it. */
        expect(thrown.type).toBe(PANIC);
        expect(thrown.error.message).toBe("cleanup");
        expect(thrown.inner).toBe(null);
    });

    test("a finalizer that throws fails the run it ends", () => {
        const s = signal(0);
        const caught = [];
        let e;
        root((r) => {
            r.recover((err) => {
                caught.push(err.error.message);
            });
            e = r.effect((cx) => {
                const v = cx.val(s);
                cx.finalize(() => {
                    if (v === 1) {
                        throw new Error("finalize");
                    }
                });
            });
        });
        expect(caught).toEqual([]);
        c.set(s, 1);
        expect(caught).toEqual(["finalize"]);
        expect(e.is(DISPOSED)).toBe(true);
    });
});

describe("an async run is torn down by the next run", () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));

    test("async spawn whose runs settle", async () => {
        const s = signal(0);
        const log = [];
        c.spawn(async (cx) => {
            const v = cx.val(s);
            cx.cleanup(() => log.push("cleanup" + v));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child" + v));
            });
            await cx.suspend(Promise.resolve());
        });
        await tick();
        c.set(s, 1);
        expect(log).toEqual(["child0", "cleanup0"]);
        await tick();
        c.set(s, 2);
        expect(log).toEqual(["child0", "cleanup0", "child1", "cleanup1"]);
    });

    test("async spawn still in flight", () => {
        const s = signal(0);
        const log = [];
        c.spawn(async (cx) => {
            const v = cx.val(s);
            cx.controller().signal.addEventListener("abort", () => log.push("abort" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            cx.finalize(() => log.push("finalize" + v));
            await cx.suspend(new Promise(() => {}));
        });
        c.set(s, 1);
        expect(log).toEqual(["abort0", "finalize0", "cleanup0"]);
    });

    test("task whose first run is still in flight", async () => {
        const s = signal(0);
        const log = [];
        const t = c.task(async (cx) => {
            const v = cx.val(s);
            cx.cleanup(() => log.push("cleanup" + v));
            return await cx.suspend(new Promise(() => {}));
        });
        c.spawn(async (cx) => {
            await cx.suspend(t);
        });
        await tick();
        c.set(s, 1);
        expect(log).toEqual(["cleanup0"]);
    });
});

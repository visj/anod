import { describe, test, expect } from "#test-runner";
import { signal, root, PANIC, ERROR, c } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe("finalize", () => {
    test("runs after sync effect completes", () => {
        const log = [];
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
                cx.finalize(() => log.push("finalize"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "finalize"]);
        c.set(s, 1);
        expect(log).toEqual(["run", "finalize", "run", "finalize"]);
    });

    test("runs when sync effect throws", () => {
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                throw new Error("boom");
            });
        });
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("multiple finalize calls run in registration order", () => {
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("a"));
                cx.finalize(() => log.push("b"));
                cx.finalize(() => log.push("c"));
            });
        });
        expect(log).toEqual(["a", "b", "c"]);
    });

    test("registered in one run does not carry to next run", () => {
        const log = [];
        const s = signal(0);
        let run = 0;
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
                run++;
                if (run === 1) {
                    cx.finalize(() => log.push("finalize-1"));
                }
            });
        });
        expect(log).toEqual(["finalize-1"]);
        c.set(s, 1);
        expect(log).toEqual(["finalize-1"]);
    });

    test("runs when async effect settles normally", async () => {
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                cx.finalize(() => log.push("finalize"));
                await cx.suspend(Promise.resolve(42));
                log.push("settled");
            });
        });
        await settle();
        expect(log).toEqual(["settled", "finalize"]);
    });

    test("runs when async effect settles with error", async () => {
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                await cx.suspend(Promise.reject(new Error("async-boom")));
            });
        });
        await settle();
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("runs when effect is disposed", () => {
        const log = [];
        const r = root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("finalize"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "finalize"]);
        log.length = 0;
        r.dispose();
        expect(log).toEqual([]);
    });

    test("crashing finalizer does not mask original error: the handler sees the run's, root() throws the finalizer's", () => {
        const log = [];
        let thrown = null;
        try {
            root((r) => {
                r.effect((cx) => {
                    cx.finalize(() => { throw new Error("finalizer-boom"); });
                    cx.recover((e) => { log.push(e.error.message); return true; });
                    throw new Error("original");
                });
            });
        } catch (err) {
            thrown = err;
        }
        expect(log).toEqual(["original"]);
        expect(thrown.type).toBe(PANIC);
        expect(thrown.error.message).toBe("finalizer-boom");
        expect(thrown.inner).toBe(null);
    });

    test("does not bubble to parent effect", () => {
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("parent-finalize"));
                cx.effect((cx2) => {
                    cx2.finalize(() => log.push("child-finalize"));
                });
            });
        });
        expect(log).toEqual(["child-finalize", "parent-finalize"]);
    });

    test("runs when async effect throws after await", async () => {
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                await cx.suspend(Promise.resolve(1));
                throw new Error("post-await-boom");
            });
        });
        await settle();
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("runs when async effect rejects without explicit suspend", async () => {
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                await cx.suspend(Promise.reject(new Error("reject")));
            });
        });
        await settle();
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("runs on dispose mid-async activation", async () => {
        const log = [];
        let resolve;
        const r = root((r) => {
            r.spawn(async (cx) => {
                cx.finalize(() => log.push("finalize"));
                await cx.suspend(new Promise((r) => { resolve = r; }));
            });
        });
        await tick();
        expect(log).toEqual([]);
        r.dispose();
        expect(log).toEqual(["finalize"]);
    });
});

describe("finalizers and cleanups in one list", () => {
    test("an effect with both: finalizers at the run's end in order, cleanups before the next run in reverse", () => {
        const log = [];
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                cx.val(s);
                cx.cleanup(() => log.push("c1"));
                cx.finalize(() => log.push("f1"));
                cx.cleanup(() => log.push("c2"));
                cx.finalize(() => log.push("f2"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "f1", "f2"]);
        log.length = 0;
        c.set(s, 1);
        expect(log).toEqual(["c2", "c1", "run", "f1", "f2"]);
    });

    test("a single cleanup is not run as a finalizer, nor a single finalizer as a cleanup", () => {
        const log = [];
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                if (cx.val(s) === 0) {
                    cx.cleanup(() => log.push("clean"));
                } else {
                    cx.finalize(() => log.push("fin"));
                }
                log.push("run" + cx.val(s));
            });
        });
        expect(log).toEqual(["run0"]);
        c.set(s, 1);
        expect(log).toEqual(["run0", "clean", "run1", "fin"]);
        c.set(s, 2);
        expect(log).toEqual(["run0", "clean", "run1", "fin", "run2", "fin"]);
    });

    test("a task's finalizer runs when its run settles, before its readers see the value", async () => {
        const log = [];
        let resolve;
        root((r) => {
            const t = r.task(async (cx) => {
                cx.finalize(() => log.push("fin"));
                return await cx.suspend(new Promise((res) => (resolve = res)));
            });
            r.effect((cx) => {
                if (!cx.pending(t)) {
                    log.push("value " + cx.val(t));
                }
            });
        });
        expect(log).toEqual([]);
        resolve(1);
        await settle();
        expect(log).toEqual(["fin", "value 1"]);
    });

    test("a task re-run while loading runs the old run's finalizers before its cleanups", async () => {
        const log = [];
        const s = signal(0);
        root((r) => {
            const t = r.task(async (cx) => {
                const v = cx.val(s);
                cx.cleanup(() => log.push("clean" + v));
                cx.finalize(() => log.push("fin" + v + " aborted " + cx.controller().signal.aborted));
                return await cx.suspend(new Promise(() => { }));
            });
            r.effect((cx) => { cx.pending(t); });
        });
        c.set(s, 1);
        expect(log).toEqual(["fin0 aborted true", "clean0"]);
    });

    test("a task's finalizer that throws fails a run that succeeded", async () => {
        let t;
        root((r) => {
            t = r.task(async (cx) => {
                cx.finalize(() => { throw "fin"; });
                return await cx.suspend(Promise.resolve(1));
            });
        });
        await settle();
        expect(t.is(ERROR)).toBe(true);
        let failed;
        root((r) => r.effect((cx) => { failed = cx.rejected(t); }));
        expect([failed.error, failed.type]).toEqual(["fin", PANIC]);
    });

    test("a disposed task runs the finalizers of its run in flight, then its cleanups", () => {
        const log = [];
        const r = root((r) => {
            r.task(async (cx) => {
                cx.cleanup(() => log.push("clean"));
                cx.finalize(() => log.push("fin"));
                return await cx.suspend(new Promise(() => { }));
            });
        });
        r.dispose();
        expect(log).toEqual(["fin", "clean"]);
    });

    test("a sync compute's finalizer runs at the end of its run", () => {
        const log = [];
        const s = signal(1);
        root((r) => {
            const k = r.compute((cx) => {
                cx.finalize(() => log.push("fin"));
                const v = cx.val(s) * 2;
                log.push("run");
                return v;
            });
            expect(k.get()).toBe(2);
        });
        expect(log).toEqual(["run", "fin"]);
    });
});

import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Effect, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


describe("defer", () => {
    test("runs after sync effect completes", () => {
        const log: string[] = [];
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                cx.defer(() => log.push("defer"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "defer"]);
        c.set(s, 1);
        expect(log).toEqual(["run", "defer", "run", "defer"]);
    });

    test("runs when sync effect throws", () => {
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.defer(() => log.push("defer"));
                cx.recover(() => { log.push("recover"); return true; });
                throw new Error("boom");
            });
        });
        expect(log).toEqual(["defer", "recover"]);
    });

    test("multiple defer calls run last registered first, as Go's defer", () => {
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.defer(() => log.push("a"));
                cx.defer(() => log.push("b"));
                cx.defer(() => log.push("c"));
            });
        });
        expect(log).toEqual(["c", "b", "a"]);
    });

    test("registered in one run does not carry to next run", () => {
        const log: string[] = [];
        const s = c.signal(0);
        let run = 0;
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                run++;
                if (run === 1) {
                    cx.defer(() => log.push("defer-1"));
                }
            });
        });
        expect(log).toEqual(["defer-1"]);
        c.set(s, 1);
        expect(log).toEqual(["defer-1"]);
    });

    test("runs when async effect settles normally", async () => {
        const log: string[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.defer(() => log.push("defer"));
                cx.suspend(Promise.resolve(42), () => {
                    log.push("settled");
                });
            });
        });
        await settle();
        expect(log).toEqual(["settled", "defer"]);
    });

    test("runs when async effect settles with error", async () => {
        const log: string[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.defer(() => log.push("defer"));
                cx.recover(() => { log.push("recover"); return true; });
                cx.suspend(Promise.reject(new Error("async-boom")), () => {});
            });
        });
        await settle();
        expect(log).toEqual(["defer", "recover"]);
    });

    test("runs when effect is disposed", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                cx.defer(() => log.push("defer"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "defer"]);
        log.length = 0;
        c.dispose(r);
        expect(log).toEqual([]);
    });

    test("crashing deferred fn does not mask original error: the handler sees the run's, root() throws the deferred fn's", () => {
        const log: string[] = [];
        let thrown = null;
        try {
            c.root((r) => {
                r.effect((cx) => {
                    cx.defer(() => { throw new Error("deferred fn-boom"); });
                    cx.recover((e) => { log.push((e.error as Error).message); return true; });
                    throw new Error("original");
                });
            });
        } catch (err) {
            thrown = err;
        }
        expect(log).toEqual(["original"]);
        expect(thrown.type).toBe(Defect.Panic);
        expect(thrown.error.message).toBe("deferred fn-boom");
        expect(thrown.inner).toBe(null);
    });

    test("does not bubble to parent effect", () => {
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.defer(() => log.push("parent-defer"));
                cx.effect((cx2) => {
                    cx2.defer(() => log.push("child-defer"));
                });
            });
        });
        expect(log).toEqual(["child-defer", "parent-defer"]);
    });

    test("runs when an async effect's step throws", async () => {
        const log: string[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.defer(() => log.push("defer"));
                cx.recover(() => { log.push("recover"); return true; });
                cx.suspend(Promise.resolve(1), () => {
                    throw new Error("post-await-boom");
                });
            });
        });
        await settle();
        expect(log).toEqual(["defer", "recover"]);
    });

    test("runs when async effect rejects without explicit suspend", async () => {
        const log: string[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.defer(() => log.push("defer"));
                cx.recover(() => { log.push("recover"); return true; });
                return Promise.reject(new Error("reject"));
            });
        });
        await settle();
        expect(log).toEqual(["defer", "recover"]);
    });

    test("runs on dispose mid-async activation", async () => {
        const log: string[] = [];
        let resolve!: (value?: unknown) => void;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.defer(() => log.push("defer"));
                cx.suspend(new Promise((r) => { resolve = r; }), () => {});
            });
        });
        await tick();
        expect(log).toEqual([]);
        c.dispose(r);
        expect(log).toEqual(["defer"]);
    });
});

describe("deferred fns and cleanups in one list", () => {
    test("an effect with both: deferred fns at the run's end, cleanups before the next run, each last registered first", () => {
        const log: string[] = [];
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                cx.cleanup(() => log.push("c1"));
                cx.defer(() => log.push("f1"));
                cx.cleanup(() => log.push("c2"));
                cx.defer(() => log.push("f2"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "f2", "f1"]);
        log.length = 0;
        c.set(s, 1);
        expect(log).toEqual(["c2", "c1", "run", "f2", "f1"]);
    });

    test("a single cleanup is not run as a deferred fn, nor a single deferred fn as a cleanup", () => {
        const log: string[] = [];
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 0) {
                    cx.cleanup(() => log.push("clean"));
                } else {
                    cx.defer(() => log.push("fin"));
                }
                log.push("run" + cx.get(s));
            });
        });
        expect(log).toEqual(["run0"]);
        c.set(s, 1);
        expect(log).toEqual(["run0", "clean", "run1", "fin"]);
        c.set(s, 2);
        expect(log).toEqual(["run0", "clean", "run1", "fin", "run2", "fin"]);
    });

    test("a task's deferred fn runs when its run settles, before its readers see the value", async () => {
        const log: string[] = [];
        let resolve!: (value: number) => void;
        c.root((r) => {
            const t = r.task((cx) => {
                cx.defer(() => log.push("fin"));
                return cx.suspend(new Promise<number>((res) => (resolve = res)), (v) => v);
            });
            r.effect((cx) => {
                if (!cx.loading(t)) {
                    log.push("value " + cx.get(t));
                }
            });
        });
        expect(log).toEqual([]);
        resolve(1);
        await settle();
        expect(log).toEqual(["fin", "value 1"]);
    });

    test("a task re-run while loading runs the old run's revoke hooks, then its deferred fns, then its cleanups", async () => {
        const log: string[] = [];
        const s = c.signal(0);
        c.root((r) => {
            const t = r.task((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("clean" + v));
                cx.defer(() => log.push("fin" + v));
                cx.revoke(() => log.push("revoke" + v));
                return cx.suspend(new Promise(() => { }), (v) => v);
            });
            r.effect((cx) => { cx.loading(t); });
        });
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "fin0", "clean0"]);
    });

    test("a task's deferred fn that throws fails a run that succeeded", async () => {
        let t!: Task<number>;
        c.root((r) => {
            t = r.task((cx) => {
                cx.defer(() => { throw "fin"; });
                return cx.suspend(Promise.resolve(1), (v) => v);
            });
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        let failed!: Defect<unknown>;
        c.root((r) => r.effect((cx) => { failed = cx.error(t)!; }));
        expect([failed.error, failed.type]).toEqual(["fin", Defect.Panic]);
    });

    test("a disposed task runs the deferred fns of its run in flight, then its cleanups", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.task((cx) => {
                cx.cleanup(() => log.push("clean"));
                cx.defer(() => log.push("fin"));
                return cx.suspend(new Promise(() => { }), (v) => v);
            });
        });
        c.dispose(r);
        expect(log).toEqual(["fin", "clean"]);
    });

    test("a sync compute's deferred fn runs at the end of its run", () => {
        const log: string[] = [];
        const s = c.signal(1);
        c.root((r) => {
            const k = r.compute((cx) => {
                cx.defer(() => log.push("fin"));
                const v = cx.get(s) * 2;
                log.push("run");
                return v;
            });
            expect(c.peek(k)).toBe(2);
        });
        expect(log).toEqual(["run", "fin"]);
    });
});

describe("deferred fns of an interrupted run", () => {
    test("run after the run's revoke hooks and read c.is(DISPOSED) as the cause: false on a re-run, true on dispose", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.revoke(() => log.push("revoke" + v));
            cx.defer(() => log.push("fin" + v + ":" + cx.is(Status.Disposed)));
            cx.suspend(new Promise(() => {}), () => {});
        });
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "fin0:false"]);
        c.dispose(sp);
        expect(log).toEqual(["revoke0", "fin0:false", "revoke1", "fin1:true"]);
    });

    test("a revoke hook registered inside a deferred fn runs at once, before the cleanups", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.defer(() => {
                cx.revoke(() => log.push("revoke" + v));
                log.push("fin" + v);
            });
            cx.cleanup(() => log.push("clean" + v));
            cx.suspend(new Promise(() => {}), () => {});
        });
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "fin0", "clean0"]);
        c.dispose(sp);
    });

    test("a spawn re-run in flight runs the old run's deferred fn once, and not again when the old promise lands", async () => {
        const s = c.signal(0);
        const ds = [deferred(), deferred()];
        const log: string[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.defer(() => log.push("fin" + v));
            cx.cleanup(() => log.push("cl" + v));
            cx.suspend(ds[v].promise, () => {
                log.push("end" + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["fin0", "cl0"]);
        ds[0].resolve();
        await settle();
        expect(log).toEqual(["fin0", "cl0"]);
        ds[1].resolve();
        await settle();
        expect(log).toEqual(["fin0", "cl0", "end1", "fin1"]);
        c.dispose(sp);
        expect(log).toEqual(["fin0", "cl0", "end1", "fin1", "cl1"]);
    });

    test("a child a deferred fn creates when a re-run interrupts the run is torn down with that run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.defer(() => {
                    if (v !== 0) {
                        return;
                    }
                    cx.effect((cx2) => {
                        log.push("F" + v);
                        cx2.cleanup(() => log.push("cleanF" + v));
                    });
                });
                cx.suspend(new Promise(() => {}), () => {});
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["F0", "cleanF0"]);
        c.dispose(r);
        expect(log).toEqual(["F0", "cleanF0"]);
    });

    test("a child a deferred fn creates when dispose interrupts the run: creating throws, the child never runs, and dispose() throws it", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.defer(() => {
                    cx.effect(() => log.push("ran"));
                });
                cx.cleanup(() => log.push("clean"));
                cx.suspend(new Promise(() => {}), () => {});
            });
        });
        let err = null;
        try {
            c.dispose(r);
        } catch (e) {
            err = e;
        }
        expect(log).toEqual(["clean"]);
        expect(err.error.message).toBe("Cannot use the context of a run that has ended");
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

describe("what a deferred fn registers or disposes", () => {
    test("a deferred fn that disposes its own effect: the run's cleanup runs at the teardown, once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("clean" + v));
                cx.defer(() => {
                    log.push("fin" + v);
                    if (v === 1) {
                        cx.dispose(e);
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["fin0", "clean0", "fin1", "clean1"]);
        expect(e.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log.length).toBe(4);
    });

    test("a cleanup a deferred fn of a completed run registers belongs to that run: it runs at the next teardown", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.defer(() => cx.cleanup(() => log.push("clean" + v)));
                log.push("run" + v);
            });
        });
        c.set(s, 1);
        c.dispose(r);
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
    });

    test("a child a deferred fn of a completed run creates belongs to that run, and goes with the next re-run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.defer(() => {
                    cx.effect((cx2) => {
                        log.push("fchild" + v);
                        cx2.cleanup(() => log.push("fclean" + v));
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["fchild0", "fclean0", "fchild1"]);
    });

    /** It runs at once, as on a disposal: never a run late (round 10, D11). */
    test("a deferred fn a cleanup registers during a re-run runs at once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.cleanup(() => {
                    cx.defer(() => log.push("fin-from-clean" + v));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "fin-from-clean0", "run1"]);
    });

    /** It belongs to the run that is ending, as one a cleanup registers. */
    test("a deferred fn a deferred fn registers runs in the same end, never a run late", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.defer(() => {
                    log.push("effect fin" + v);
                    cx.defer(() => log.push("effect nested fin" + v));
                });
            });
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.defer(() => {
                    log.push("spawn fin" + v);
                    cx.defer(() => log.push("spawn nested fin" + v));
                });
                return cx.suspend(Promise.resolve(v), () => { });
            });
        });
        await settle();
        expect(log).toEqual(["effect fin0", "effect nested fin0", "spawn fin0", "spawn nested fin0"]);
        log.length = 0;
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["effect fin1", "effect nested fin1", "spawn fin1", "spawn nested fin1"]);
        c.dispose(r);
    });
});

describe("deferred fns of a shielded run", () => {

    test("a shielded spawn's deferred re-run: the old run's deferred fn, then its cleanups, then the new run", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.defer(() => log.push("fin" + v));
            cx.cleanup(() => log.push("cl" + v));
            log.push("start" + v);
            const end = () => {
                log.push("end" + v);
            };
            if (v === 0) {
                cx.shield();
                cx.suspend(d.promise, end);
            } else {
                end();
            }
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["start0"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["start0", "end0", "fin0", "cl0", "start2", "end2", "fin2"]);
        c.dispose(sp);
    });
});

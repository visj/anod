import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

function deferred() {
    let resolve!: (value?: any) => void, reject!: (error?: any) => void;
    const promise = new Promise<any>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("finalize", () => {
    test("runs after sync effect completes", () => {
        const log: any[] = [];
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                cx.finalize(() => log.push("finalize"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "finalize"]);
        c.set(s, 1);
        expect(log).toEqual(["run", "finalize", "run", "finalize"]);
    });

    test("runs when sync effect throws", () => {
        const log: any[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                throw new Error("boom");
            });
        });
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("multiple finalize calls run in registration order", () => {
        const log: any[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("a"));
                cx.finalize(() => log.push("b"));
                cx.finalize(() => log.push("c"));
            });
        });
        expect(log).toEqual(["a", "b", "c"]);
    });

    test("registered in one run does not carry to next run", () => {
        const log: any[] = [];
        const s = c.signal(0);
        let run = 0;
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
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
        const log: any[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.suspend(Promise.resolve(42), () => {
                    log.push("settled");
                });
            });
        });
        await settle();
        expect(log).toEqual(["settled", "finalize"]);
    });

    test("runs when async effect settles with error", async () => {
        const log: any[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                cx.suspend(Promise.reject(new Error("async-boom")), () => {});
            });
        });
        await settle();
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("runs when effect is disposed", () => {
        const log: any[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("finalize"));
                log.push("run");
            });
        });
        expect(log).toEqual(["run", "finalize"]);
        log.length = 0;
        c.dispose(r);
        expect(log).toEqual([]);
    });

    test("crashing finalizer does not mask original error: the handler sees the run's, root() throws the finalizer's", () => {
        const log: any[] = [];
        let thrown = null;
        try {
            c.root((r) => {
                r.effect((cx) => {
                    cx.finalize(() => { throw new Error("finalizer-boom"); });
                    cx.recover((e) => { log.push((e.error as any).message); return true; });
                    throw new Error("original");
                });
            });
        } catch (err) {
            thrown = err;
        }
        expect(log).toEqual(["original"]);
        expect(thrown.type).toBe(Defect.Panic);
        expect(thrown.error.message).toBe("finalizer-boom");
        expect(thrown.inner).toBe(null);
    });

    test("does not bubble to parent effect", () => {
        const log: any[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("parent-finalize"));
                cx.effect((cx2) => {
                    cx2.finalize(() => log.push("child-finalize"));
                });
            });
        });
        expect(log).toEqual(["child-finalize", "parent-finalize"]);
    });

    test("runs when an async effect's step throws", async () => {
        const log: any[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                cx.suspend(Promise.resolve(1), () => {
                    throw new Error("post-await-boom");
                });
            });
        });
        await settle();
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("runs when async effect rejects without explicit suspend", async () => {
        const log: any[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.recover(() => { log.push("recover"); return true; });
                return Promise.reject(new Error("reject"));
            });
        });
        await settle();
        expect(log).toEqual(["finalize", "recover"]);
    });

    test("runs on dispose mid-async activation", async () => {
        const log: any[] = [];
        let resolve!: (value?: any) => void;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => log.push("finalize"));
                cx.suspend(new Promise((r) => { resolve = r; }), () => {});
            });
        });
        await tick();
        expect(log).toEqual([]);
        c.dispose(r);
        expect(log).toEqual(["finalize"]);
    });
});

describe("finalizers and cleanups in one list", () => {
    test("an effect with both: finalizers at the run's end in order, cleanups before the next run in reverse", () => {
        const log: any[] = [];
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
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
        const log: any[] = [];
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 0) {
                    cx.cleanup(() => log.push("clean"));
                } else {
                    cx.finalize(() => log.push("fin"));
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

    test("a task's finalizer runs when its run settles, before its readers see the value", async () => {
        const log: any[] = [];
        let resolve!: (value?: any) => void;
        c.root((r) => {
            const t = r.task((cx) => {
                cx.finalize(() => log.push("fin"));
                return cx.suspend(new Promise<any>((res) => (resolve = res)), (v) => v);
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

    test("a task re-run while loading runs the old run's finalizers before its cleanups", async () => {
        const log: any[] = [];
        const s = c.signal(0);
        c.root((r) => {
            const t = r.task((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("clean" + v));
                cx.finalize(() => log.push("fin" + v + " aborted " + cx.controller().signal.aborted));
                return cx.suspend(new Promise(() => { }), (v) => v);
            });
            r.effect((cx) => { cx.loading(t); });
        });
        c.set(s, 1);
        expect(log).toEqual(["fin0 aborted true", "clean0"]);
    });

    test("a task's finalizer that throws fails a run that succeeded", async () => {
        let t: any;
        c.root((r) => {
            t = r.task((cx) => {
                cx.finalize(() => { throw "fin"; });
                return cx.suspend(Promise.resolve(1), (v) => v);
            });
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        let failed!: Defect<unknown>;
        c.root((r) => r.effect((cx) => { failed = cx.error(t)!; }));
        expect([failed.error, failed.type]).toEqual(["fin", Defect.Panic]);
    });

    test("a disposed task runs the finalizers of its run in flight, then its cleanups", () => {
        const log: any[] = [];
        const r = c.root((r) => {
            r.task((cx) => {
                cx.cleanup(() => log.push("clean"));
                cx.finalize(() => log.push("fin"));
                return cx.suspend(new Promise(() => { }), (v) => v);
            });
        });
        c.dispose(r);
        expect(log).toEqual(["fin", "clean"]);
    });

    test("a sync compute's finalizer runs at the end of its run", () => {
        const log: any[] = [];
        const s = c.signal(1);
        c.root((r) => {
            const k = r.compute((cx) => {
                cx.finalize(() => log.push("fin"));
                const v = cx.get(s) * 2;
                log.push("run");
                return v;
            });
            expect(c.peek(k)).toBe(2);
        });
        expect(log).toEqual(["run", "fin"]);
    });
});

describe("finalizers of an interrupted run", () => {
    test("see the run's controller aborted and read c.is(DISPOSED) as the cause: false on a re-run, true on dispose", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.controller();
            cx.finalize(() => log.push("fin" + v + ":" + cx.controller().signal.aborted + ":" + cx.is(Status.Disposed)));
            cx.suspend(new Promise(() => {}), () => {});
        });
        c.set(s, 1);
        expect(log).toEqual(["fin0:true:false"]);
        c.dispose(sp);
        expect(log).toEqual(["fin0:true:false", "fin1:true:true"]);
    });

    test("a cleanup after a finalizer that asked for the controller still sees it aborted", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.controller();
            cx.finalize(() => cx.controller());
            cx.cleanup(() => log.push("clean" + v + ":" + cx.controller().signal.aborted));
            cx.suspend(new Promise(() => {}), () => {});
        });
        c.set(s, 1);
        expect(log).toEqual(["clean0:true"]);
        c.dispose(sp);
    });

    test("a spawn re-run in flight runs the old run's finalizer once, and not again when the old promise lands", async () => {
        const s = c.signal(0);
        const ds = [deferred(), deferred()];
        const log: any[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.finalize(() => log.push("fin" + v));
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

    test("a child a finalizer creates when a re-run interrupts the run is torn down with that run", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.finalize(() => {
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

    test("a child a finalizer creates when dispose interrupts the run: creating throws, the child never runs, and dispose() throws it", () => {
        const log: any[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => {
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
        expect(err.error.message).toBe("Cannot read a disposed node or yourself");
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

describe("what a finalizer registers or disposes", () => {
    test("a finalizer that disposes its own effect: the run's cleanup runs at the teardown, once", () => {
        const s = c.signal(0);
        const log: any[] = [];
        let e: any;
        c.root((r) => {
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("clean" + v));
                cx.finalize(() => {
                    log.push("fin" + v);
                    if (v === 1) {
                        c.dispose(e);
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

    test("a cleanup a finalizer of a completed run registers belongs to that run: it runs at the next teardown", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.finalize(() => cx.cleanup(() => log.push("clean" + v)));
                log.push("run" + v);
            });
        });
        c.set(s, 1);
        c.dispose(r);
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
    });

    test("a child a finalizer of a completed run creates belongs to that run, and goes with the next re-run", () => {
        const s = c.signal(0);
        const log: any[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.finalize(() => {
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
    test("a finalizer a cleanup registers during a re-run runs at once", () => {
        const s = c.signal(0);
        const log: any[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.cleanup(() => {
                    cx.finalize(() => log.push("fin-from-clean" + v));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "fin-from-clean0", "run1"]);
    });
});

describe("finalizers of a shielded run", () => {
    test("a graceful dispose waits: the run finalizes at its end, then the abort and the cleanups run, each once", async () => {
        const d = deferred();
        const log: any[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                const ctrl = cx.controller();
                ctrl.signal.addEventListener("abort", () => log.push("abort"));
                cx.cleanup(() => log.push("cleanup:" + ctrl.signal.aborted));
                cx.finalize(() => log.push("finalize"));
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    log.push("end");
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual([]);
        d.resolve();
        await settle();
        expect(log).toEqual(["end", "finalize", "abort", "cleanup:true", "root"]);
    });

    test("a shielded spawn's deferred re-run: the old run's finalizer, then its cleanups, then the new run", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: any[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.finalize(() => log.push("fin" + v));
            cx.cleanup(() => log.push("cl" + v));
            log.push("start" + v);
            const end = () => {
                log.push("end" + v);
            };
            if (v === 0) {
                cx.shield(true);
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

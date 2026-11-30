import { describe, test, expect, expectCollected, thrown, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Disposable } from "#anod-internal";
import type { Compute, Effect, Root, RootContext, Signal, Spawn, Subscribe, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


/** A spawn that shields and waits on `promise`, logging its cleanup. */
function shielded(c: RootContext, promise: PromiseLike<unknown>, log: unknown[], name: string) {
    return c.spawn((c) => {
        c.shield(true);
        c.cleanup(() => log.push("clean:" + name));
        c.suspend(promise, () => {
            log.push("end:" + name);
        });
    });
}


describe("dispose", () => {
    describe("scope", () => {
        test("disables updates and clears computation's value", () => {
            let count = 0;
            let s1!: Signal<number>;
            let c1!: Compute<number>;

            /** Changed 2026-11-23 (snapshot): a root fn is a run, so the write is made after it returns. */
            const r1 = c.root(r => {
                count = 0;
                s1 = r.signal(0);
                c1 = r.compute(c => {
                    count++;
                    return c.get(s1);
                });

                expect(c.peek(c1)).toBe(0);
                expect(count).toBe(1);
            });

            c.set(s1, 1);
            expect(c.peek(c1)).toBe(1);
            expect(count).toBe(2);

            c.dispose(r1);
            c.set(s1, 2);

            expect(count).toBe(2); // "Compute should not execute after disposal"
            /** A disposed compute has no value: reading it throws (D4). */
            expect(() => c.peek(c1)).toThrow("Cannot read a disposed node or yourself");
        });
    });

    describe("computations", () => {
        test("persists through cycle when manually disposed", () => {
            let after!: () => number;
            c.root(r => {
                const s1 = r.signal(0);
                const c1 = r.compute(c => c.get(s1));
                let count = 0;

                r.effect(c => {
                    c.effect(c2 => {
                        if (c2.get(s1) > 0) {
                            c2.dispose(c1);
                        }
                    });
                    c.effect(c2 => {
                        count += (c2.get(c1) || 0);
                    });
                });

                r.set(s1, r.peek(s1) + 1);
                r.set(s1, r.peek(s1) + 1);
                /** Changed 2026-11-23 (snapshot): a root fn is a run, so its
                 *  writes are queued, as in the original scope-based test:
                 *  both read 0 and write 1, which lands when the fn returns.
                 *  There e3 runs once before c1 is disposed (adds 1). */
                expect(count).toBe(0);
                after = () => count;
            });
            expect(after()).toBe(1);
        });
    });

    describe("bound dep1 error/dispose guards", () => {
        test("bound compute throws when dep1 has FLAG_ERROR", () => {
            const s1 = c.signal(1);
            const bad = c.compute((cx) => {
                if (cx.get(s1) > 1) {
                    throw new Error("boom");
                }
                return cx.get(s1);
            });
            const bound = c.compute(bad, (val) => val * 2);
            expect(c.peek(bound)).toBe(2);

            // Make bad error
            c.set(s1, 2);
            // Pulling bound should propagate the error from bad
            c.peek(bound);
            expect(bound.is(Status.Error)).toBe(true);
        });

        test("bound compute keeps its value when dep1 is disposed", () => {
            const s1 = c.signal(1);
            const dep = c.compute((cx) => cx.get(s1));
            const bound = c.compute(dep, (val) => val * 2);
            expect(c.peek(bound)).toBe(2);

            // D4: a disposed dep never notifies, so bound has no reason to re-run
            c.dispose(dep);
            expect(c.peek(bound)).toBe(2);
            expect(bound.is(Status.Error)).toBe(false);
        });

        test("bound compute fails with ILLEGAL_READ when it re-runs after dep1 is disposed", () => {
            const s1 = c.signal(1);
            const dep = c.compute((cx) => cx.get(s1));
            let calls = 0;
            const bound = c.compute(dep, (val) => {
                calls++;
                return val;
            });
            expect(c.peek(bound)).toBe(1);

            c.dispose(dep);
            c.refresh(bound);
            const v = c.peek(bound);
            expect(bound.is(Status.Error)).toBe(true);
            expect((v as Defect<Error>).error.message).toMatch(/disposed/);
            // the fn is skipped, so it never sees the disposed dep's null
            expect(calls).toBe(1);
        });

        test("bound effect fails with ILLEGAL_READ when it re-runs after dep1 is disposed, without calling its fn", () => {
            let dep!: Compute<number>;
            const other = c.root((r) => {
                dep = r.compute(() => 1);
            });
            const errors: string[] = [];
            let calls = 0;
            let e!: Effect;
            c.root((r) => {
                r.recover((err) => {
                    errors.push((err.error as Error).message);
                    return true;
                });
                e = r.effect(dep, () => {
                    calls++;
                });
            });
            c.dispose(other);
            c.refresh(e);
            expect(calls).toBe(1);
            expect(errors.length).toBe(1);
            expect(errors[0]).toMatch(/disposed/);
        });
    });

    describe("disposed owner guards", () => {
        test("disposed root cannot create compute", () => {
            /** Its context kept past its fn, on purpose: what misuse gets. */
            let rc!: RootContext;
            // oxlint-disable-next-line anod/no-context-escape -- what a disposed root's kept context does
            const r = c.root((x) => { rc = x; });
            c.dispose(r);
            // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
            expect(() => rc.compute((cx) => 1)).toThrow();
        });

        test("disposed root cannot create effect", () => {
            /** Its context kept past its fn, on purpose: what misuse gets. */
            let rc!: RootContext;
            // oxlint-disable-next-line anod/no-context-escape -- what a disposed root's kept context does
            const r = c.root((x) => { rc = x; });
            c.dispose(r);
            // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
            expect(() => rc.effect(() => {})).toThrow();
        });

        test("disposed root cannot create task", () => {
            /** Its context kept past its fn, on purpose: what misuse gets. */
            let rc!: RootContext;
            // oxlint-disable-next-line anod/no-context-escape -- what a disposed root's kept context does
            const r = c.root((x) => { rc = x; });
            c.dispose(r);
            // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
            expect(() => rc.task((cx) => cx.suspend(Promise.resolve(1), (v: unknown) => v))).toThrow();
        });

        test("disposed root cannot create spawn", () => {
            /** Its context kept past its fn, on purpose: what misuse gets. */
            let rc!: RootContext;
            // oxlint-disable-next-line anod/no-context-escape -- what a disposed root's kept context does
            const r = c.root((x) => { rc = x; });
            c.dispose(r);
            // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
            expect(() => rc.spawn((cx) => { cx.suspend(Promise.resolve(), () => { }); })).toThrow();
        });

    });

    describe("async disposal: task disposes while awaited", () => {
        test("task dispose panics awaiting task (sets FLAG_ERROR)", async () => {
            /**
             * A task awaiting another task via c.suspend(taskB). When taskB
             * disposes, the awaiting task should error (like a thrown error).
             */
            let resolve!: (value?: unknown) => void;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

            const taskA = c.task((cx) => {
                return cx.suspend(taskB, (v) => v);
            });

            await settle();
            expect(taskA.is(Status.Loading)).toBe(true);
            expect(taskB.is(Status.Loading)).toBe(true);

            // Dispose taskB while taskA is awaiting it
            c.dispose(taskB);
            await settle();

            // taskA should now be in error state
            expect(taskA.is(Status.Error)).toBe(true);
            expect(taskA.is(Status.Loading)).toBe(false);
        });

        test("a waiting task that does not catch it settles with the PANIC Defect, not wrapped again", async () => {
            let taskRoot!: Root;
            let task!: Task<never>;
            let waiter!: Task<unknown>;
            const r = c.root((r) => {
                taskRoot = r.root((rt) => {
                    task = rt.task((cx) => cx.suspend(new Promise<never>(() => {}), (v) => v));
                });
                waiter = r.task((cx) => cx.suspend(task, (v) => v));
            });
            c.dispose(taskRoot);
            await settle();
            expect(waiter.is(Status.Error)).toBe(true);
            const v = c.peek(waiter) as Defect<Error>;
            expect(v).toBeInstanceOf(Defect);
            expect(v.type).toBe(Defect.Panic);
            expect(v.error.message).toBe("Awaited task was disposed");
            c.dispose(r);
        });

        test("task dispose panics awaiting spawn (self-recover keeps alive)", async () => {
            /**
             * A spawn awaiting a task via c.suspend(task). When the task
             * disposes, the spawn's promise rejects. If the spawn has a
             * self-recover handler that returns true, the spawn survives
             * (no dispose, no cleanup). Cleanup only runs on explicit dispose.
             */
            let resolve!: (value?: unknown) => void;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

            let recovered = null;
            let cleanupRan = false;
            const r = c.root((r) => {
                r.spawn((cx) => {
                    cx.cleanup(() => { cleanupRan = true; });
                    cx.recover((err) => {
                        recovered = err;
                        return true; // self-recover: node stays alive
                    });
                    cx.suspend(taskB, () => { });
                });
            });

            await settle();
            expect(cleanupRan).toBe(false);
            expect(recovered).toBe(null);

            // Dispose taskB
            c.dispose(taskB);
            await settle();

            // Spawn self-recovered: stays alive, no cleanup yet
            expect(recovered).not.toBeNull();
            expect(cleanupRan).toBe(false);

            // Cleanup runs when we explicitly dispose
            c.dispose(r);
            expect(cleanupRan).toBe(true);
        });

        test("multiple awaiters: all panic when task disposes", async () => {
            let resolve!: (value?: unknown) => void;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

            let errors = 0;
            const r = c.root((r) => {
                for (let i = 0; i < 3; i++) {
                    r.spawn((cx) => {
                        cx.recover(() => { errors++; return true; });
                        cx.suspend(taskB, () => { });
                    });
                }
            });

            await settle();
            expect(errors).toBe(0);

            c.dispose(taskB);
            await settle();

            expect(errors).toBe(3);
            c.dispose(r);
        });

        test("disposed task: awaiting spawn cleanup runs", async () => {
            /**
             * Even without its own recover(), the spawn's cleanup must run
             * so resources allocated before the await are released. The
             * root's handler takes the failure.
             */
            const errors: string[] = [];
            let resolve!: (value?: unknown) => void;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

            let cleanups = 0;
            const r = c.root((r) => {
                r.recover((err) => { errors.push((err.error as Error).message); });
                r.spawn((cx) => {
                    cx.cleanup(() => { cleanups++; });
                    cx.suspend(taskB, () => { });
                });
            });

            await settle();
            expect(cleanups).toBe(0);

            c.dispose(taskB);
            await settle();

            expect(cleanups).toBe(1);
            expect(errors).toEqual(["Awaited task was disposed"]);
            c.dispose(r);
        });

        test("GC: panic'd nodes are fully freed", async () => {
            let resolve!: (value?: unknown) => void;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; }), (v) => v));

            const refs = (() => {
                const nodes: Root[] = [];
                const r = c.root((r) => {
                    r.spawn((cx) => {
                        /**
                         * The PANIC reaches the spawn inside c.dispose(taskB),
                         * and with no handler it would be thrown from there.
                         */
                        cx.suspend(taskB, () => { }, () => { });
                    });
                });
                nodes.push(r);
                c.dispose(taskB);
                // r is still alive — dispose it
                c.dispose(r);
                return nodes.map((n) => new WeakRef(n));
            })();

            await expectCollected(refs);
            for (const ref of refs) {
                expect(ref.deref()).toBeUndefined();
            }
        });
    });

    test("the global c has no node of its own: c.dispose() and c.refresh() do nothing", async () => {
        const s = c.signal(1);
        let runs = 0;
        const e = c.effect((c) => { c.get(s); runs++; });
        await c.dispose();
        c.refresh();
        expect(runs).toBe(1);
        expect(e.is(Status.Disposed)).toBe(false);
        c.set(s, 2);
        expect(runs).toBe(2);
        c.dispose(e);
    });
});

describe("dispose from inside a run", () => {
    test("an effect that disposes itself finishes its run, then is torn down once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.cleanup(() => log.push("clean" + v));
                if (v === 1) {
                    cx.dispose(e);
                    log.push("after-dispose");
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "clean0", "run1", "after-dispose", "clean1"]);
        expect(e.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log.length).toBe(5);
    });

    test("a child created after the owner asked to dispose itself is disposed with it", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect, child!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.dispose(e);
                    child = cx.effect((cx2) => {
                        cx2.get(s);
                        log.push("child");
                        cx2.cleanup(() => log.push("child-clean"));
                    });
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["child", "child-clean"]);
        expect(child.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual(["child", "child-clean"]);
    });

    test("an effect disposes itself through its own context in its first run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                log.push("run" + cx.get(s));
                cx.dispose();
                cx.cleanup(() => log.push("clean"));
            });
        });
        expect(log).toEqual(["run0", "clean"]);
        expect(e.is(Status.Disposed)).toBe(true);
        c.set(s, 1);
        expect(log).toEqual(["run0", "clean"]);
    });

    test("a child that disposes its owner: the child finishes its run, a sibling queued in the pass runs once more, then the tree goes", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let A!: Effect;
        c.root((r) => {
            A = r.effect((cx) => {
                cx.cleanup(() => log.push("cleanA"));
                cx.effect((cx2) => {
                    const v = cx2.get(s);
                    if (v === 1) {
                        cx2.dispose(A);
                        log.push("asked, disposed: " + A.is(Status.Disposed));
                    }
                    cx2.cleanup(() => log.push("cleanChild" + v));
                });
                cx.effect((cx2) => log.push("sib" + cx2.get(s)));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["sib0", "cleanChild0", "asked, disposed: false", "sib1", "cleanChild1", "cleanA"]);
        expect(A.is(Status.Disposed)).toBe(true);
    });

    test("an effect that disposes its root: the root's cleanup runs once, last, and nothing re-runs", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let aRuns = 0;
        let bRuns = 0;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => {
                aRuns++;
                if (cx.get(s) === 1) {
                    cx.dispose(r);
                }
            });
            r.effect((cx) => {
                bRuns++;
                cx.get(s);
                cx.cleanup(() => log.push("b"));
            });
        });
        c.set(s, 1);
        expect(r.is(Status.Disposed)).toBe(true);
        expect(log.filter((x) => x === "root").length).toBe(1);
        expect(log[log.length - 1]).toBe("root");
        const a = aRuns;
        const b = bRuns;
        c.set(s, 2);
        expect([aRuns, bRuns]).toEqual([a, b]);
    });

    test("a compute that disposes itself in its own pull returns its run's value, then reading it throws", () => {
        const s = c.signal(1);
        let k!: Compute<number>;
        const log: string[] = [];
        c.root((r) => {
            k = r.compute((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("clean" + v));
                if (v === 2) {
                    cx.dispose(k);
                }
                return v * 10;
            }, void 0, Mode.Lazy);
        });
        expect(c.peek(k)).toBe(10);
        c.set(s, 2);
        expect(c.peek(k)).toBe(20);
        expect(k.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["clean1", "clean2"]);
        expect(() => c.peek(k)).toThrow();
    });

    test("a compute whose write wakes an effect that disposes it: get() returns its run's value", () => {
        const s = c.signal(1);
        const flag = c.signal(false);
        let k!: Compute<number>;
        c.root((r) => {
            k = r.compute((cx) => {
                const v = cx.get(s);
                if (v === 2) {
                    cx.set(flag, true);
                }
                return v * 10;
            });
            r.effect(flag, (f, cx) => {
                if (f) {
                    cx.dispose(k);
                }
            });
        });
        c.set(s, 2);
        expect(c.peek(k)).toBe(20);
        expect(k.is(Status.Disposed)).toBe(true);
    });

    test("an effect that disposes itself and throws: torn down once, the error goes to its owner", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("clean" + v));
                if (v === 1) {
                    cx.dispose(e);
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["clean0", "root:x", "clean1"]);
        c.set(s, 2);
        expect(log.length).toBe(3);
    });

    test("an effect that disposes itself and throws into its own handler is still disposed", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("own:" + err.error));
                cx.cleanup(() => log.push("clean" + v));
                if (v === 1) {
                    cx.dispose(e);
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["clean0", "own:x", "clean1"]);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("an effect's cleanup that disposes it on a re-run: the run happens, then one teardown", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.cleanup(() => {
                    log.push("clean" + v);
                    if (v === 0) {
                        cx.dispose(e);
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
        expect(e.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log.length).toBe(4);
    });

    test("a child's cleanup that disposes its owner while the owner is being disposed is a no-op", () => {
        const log: string[] = [];
        let o!: Effect;
        c.root((r) => {
            o = r.effect((cx) => {
                cx.cleanup(() => log.push("o"));
                cx.effect((cx2) => cx2.cleanup(() => {
                    cx2.dispose(o);
                    cx2.dispose(o, true);
                    log.push("child");
                }));
            });
        });
        c.dispose(o);
        expect(log).toEqual(["child", "o"]);
    });

    test("an effect's own recover handler that disposes it: one cleanup per run, and it never runs again", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                cx.cleanup(() => log.push("clean"));
                cx.recover(() => {
                    log.push("recover");
                    cx.dispose(e);
                });
                if (cx.get(s) === 1) {
                    throw new Error("x");
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["clean", "recover", "clean"]);
        expect(e.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        c.set(s, 1);
        expect(log.length).toBe(3);
    });

    test("a root's recover handler that disposes the root: the root's cleanup runs once, last", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root-clean"));
            r.recover(() => {
                log.push("recover");
                r.dispose(r);
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("e-clean"));
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
        expect(log.filter((x) => x === "root-clean").length).toBe(1);
        /** One per run: the re-run's teardown, then the failed run's. */
        expect(log.filter((x) => x === "e-clean").length).toBe(2);
        expect(log[log.length - 1]).toBe("root-clean");
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

describe("a dispose made while busy is scheduled", () => {
    test("disposals made in an effect's run, of every kind, land once the run is done", () => {
        const t = c.signal(0);
        let k!: Compute<number>, e2!: Effect, a!: Subscribe, r2!: Root;
        let during;
        c.root((r) => {
            k = r.compute(() => 1);
            e2 = r.effect(() => {});
            a = r.subscribe(r.signal(0), () => {});
            r2 = r.root(() => {});
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    cx.dispose(k);
                    cx.dispose(e2);
                    cx.dispose(a);
                    cx.dispose(r2);
                    during = [k.is(Status.Disposed), e2.is(Status.Disposed), a.is(Status.Disposed), r2.is(Status.Disposed), cx.get(k)];
                }
            });
        });
        c.set(t, 1);
        expect(during).toEqual([false, false, false, false, 1]);
        expect([k.is(Status.Disposed), e2.is(Status.Disposed), a.is(Status.Disposed), r2.is(Status.Disposed)]).toEqual([true, true, true, true]);
    });

    test("a compute disposed inside a batch still reads its value until the batch ends, then throws", () => {
        let k!: Compute<number>;
        const seen: unknown[] = [];
        c.root((r) => {
            k = r.compute(() => 7);
        });
        c.batch(() => {
            c.dispose(k);
            seen.push(k.is(Status.Disposed), c.peek(k));
        });
        expect(seen).toEqual([false, 7]);
        expect(k.is(Status.Disposed)).toBe(true);
        expect(() => c.peek(k)).toThrow();
    });

    test("an effect disposed by an earlier sibling in the same pass: one more run, each cleanup once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let a!: Effect;
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.dispose(a);
                }
            });
            a = r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.cleanup(() => log.push("clean" + v));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
        expect(a.is(Status.Disposed)).toBe(true);
    });

    test("a spawn disposed by an earlier sibling in the same pass: it starts once more, is aborted, never continues", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        let sp!: Spawn;
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.dispose(sp);
                }
            });
            sp = r.spawn((cx) => {
                const v = cx.get(s);
                log.push("start" + v);
                cx.controller().signal.addEventListener("abort", () => log.push("abort" + v));
                cx.suspend(tick(), () => {
                    log.push("cont" + v);
                });
            });
        });
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["start0", "abort0", "start1", "abort1"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("an effect that writes a signal and disposes the root that reads it, in one run: the root never sees the write", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const log: string[] = [];
        const other = c.root((r) => {
            r.effect((cx) => {
                log.push("t" + cx.get(t));
            });
        });
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.set(t, 1);
                    cx.dispose(other);
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["t0"]);
        expect(c.peek(t)).toBe(1);
    });

    test("a write and a dispose in one batch, in either order: the disposed effect does not see the write", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let e1!: Effect, e2!: Effect;
        c.root((r) => {
            e1 = r.effect((cx) => log.push("a" + cx.get(s)));
            e2 = r.effect((cx) => log.push("b" + cx.get(s)));
        });
        c.batch(() => {
            c.set(s, 1);
            c.dispose(e1);
        });
        c.batch(() => {
            c.dispose(e2);
            c.set(s, 2);
        });
        expect(log).toEqual(["a0", "b0", "b1"]);
    });

    test("an effect created and disposed in one batch runs at creation only", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.batch(() => {
            const e = c.effect((cx) => log.push("e" + cx.get(s)));
            c.set(s, 1);
            c.dispose(e);
        });
        c.set(s, 2);
        expect(log).toEqual(["e0"]);
    });

    test("dispose() and refresh() of one effect in a batch, in either order: it never runs again", () => {
        const log: string[] = [];
        let e1!: Effect, e2!: Effect;
        c.root((r) => {
            e1 = r.effect(() => log.push("e1"));
            e2 = r.effect(() => log.push("e2"));
        });
        c.batch(() => {
            c.dispose(e1);
            c.refresh(e1);
            c.refresh(e2);
            c.dispose(e2);
        });
        expect(log).toEqual(["e1", "e2"]);
        expect(e1.is(Status.Disposed)).toBe(true);
        expect(e2.is(Status.Disposed)).toBe(true);
    });

    test("an owner refreshed and then disposed by its child's run is torn down and never re-runs", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let o!: Effect;
        c.root((r) => {
            o = r.effect((cx) => {
                log.push("o");
                cx.cleanup(() => log.push("oc"));
                cx.effect((cx2) => {
                    if (cx2.get(s) === 1) {
                        cx2.refresh(o);
                        cx2.dispose(o);
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["o", "oc"]);
        expect(o.is(Status.Disposed)).toBe(true);
    });

    test("a batch fn that throws after a dispose call still disposes", () => {
        const s = c.signal(0);
        const log: number[] = [];
        const e = c.effect((cx) => log.push(cx.get(s)));
        const err = thrown(() => c.batch(() => {
            c.dispose(e);
            c.set(s, 1);
            throw new Error("x");
        }));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("x");
        expect(e.is(Status.Disposed)).toBe(true);
        expect(log).toEqual([0]);
    });

    test("a dispose an effect queues survives another effect throwing in the same flush", () => {
        const s = c.signal(0);
        const other = c.signal(0);
        let runs = 0;
        let victim!: Effect;
        c.root((r) => {
            victim = r.effect((cx) => {
                cx.get(other);
                runs++;
            });
            r.effect((cx) => {
                const v = cx.get(s);
                cx.effect(() => { });
                if (v === 1) {
                    cx.dispose(victim);
                }
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        c.set(other, 1);
        expect(victim.is(Status.Disposed)).toBe(true);
        expect(runs).toBe(1);
    });
});

describe("disposing a node others read", () => {
    test("a disposed compute no longer notifies its readers; a reader's next run fails into recover", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        let k!: Compute<number>;
        const errs: string[] = [];
        const seen: unknown[] = [];
        c.root((r) => {
            r.recover((e) => errs.push((e.error as Error).message));
            k = r.compute((cx) => cx.get(s) + 1);
            r.effect((cx) => {
                cx.get(t);
                seen.push(cx.get(k));
            });
        });
        c.dispose(k);
        c.set(s, 5);
        expect(seen).toEqual([1]);
        c.set(t, 1);
        expect(errs).toEqual(["Cannot read a disposed node or yourself"]);
    });

    test("c.get(), c.loading() and c.error() of a disposed compute throw ILLEGAL_READ into the reader", () => {
        const t = c.signal(0);
        const out: unknown[] = [];
        let k!: Compute<number>;
        c.root((r) => {
            k = r.compute(() => 1);
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    for (const f of [() => cx.get(k), () => cx.loading(k), () => cx.error(k), () => cx.loading([k])]) {
                        try {
                            f();
                            out.push("ok");
                        } catch (e) {
                            out.push(e.message);
                        }
                    }
                }
            });
        });
        c.dispose(k);
        c.set(t, 1);
        expect(out).toEqual(Array(4).fill("Cannot read a disposed node or yourself"));
    });

    test("creating any kind of node through a disposed root's kept context throws", () => {
        let saved!: RootContext;
        const r = c.root((r) => {
            // oxlint-disable-next-line anod/no-context-escape -- what a disposed root's kept context does
            saved = r;
        });
        c.dispose(r);
        // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
        expect(() => saved.effect(() => {})).toThrow();
        // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
        expect(() => saved.compute(() => 1)).toThrow();
        // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
        expect(() => saved.subscribe(c.signal(0), () => {})).toThrow();
        // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
        expect(() => saved.spawn(async () => {})).toThrow();
        // oxlint-disable-next-line anod/no-deferred-creation -- what a disposed root's kept context does
        expect(() => saved.task(async () => 1)).toThrow();
    });
});

describe("dispose(true)", () => {
    test("without a shield it disposes as dispose() does, for every kind, and any later dispose is a no-op", () => {
        const log: string[] = [];
        const s = c.signal(0);
        let nodes!: Disposable[], r;
        r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            nodes = [
                r.compute((cx) => cx.cleanup(() => log.push("compute"))),
                r.task((cx) => {
                    cx.cleanup(() => log.push("task"));
                    return tick();
                }),
                r.effect((cx) => cx.cleanup(() => log.push("effect"))),
                r.spawn((cx) => {
                    cx.cleanup(() => log.push("spawn"));
                    return tick();
                }),
                /** A subscription has no cleanups. */
                r.subscribe(s, () => {})
            ];
        });
        for (const n of nodes) {
            c.dispose(n, true);
            c.dispose(n);
            c.dispose(n, true);
        }
        expect(nodes.map((n) => n.is(Status.Disposed))).toEqual([true, true, true, true, true]);
        expect(log).toEqual(["compute", "task", "effect", "spawn"]);
        c.dispose(r, true);
        c.dispose(r);
        c.dispose(r, true);
        expect(log).toEqual(["compute", "task", "effect", "spawn", "root"]);
    });

    test("a forced held tree tears down in order at each level: abort, finalizers, children, cleanups, once", async () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root-clean"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.controller().signal.addEventListener("abort", () => log.push("A-abort"));
                cx.finalize(() => log.push("A-fin"));
                cx.cleanup(() => log.push("A-clean"));
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.controller().signal.addEventListener("abort", () => log.push("B-abort"));
                    cx2.finalize(() => log.push("B-fin"));
                    cx2.cleanup(() => log.push("B-clean"));
                    cx2.suspend(new Promise(() => {}), () => {
                        log.push("B-cont");
                    });
                });
                cx.suspend(new Promise(() => {}), () => {
                    log.push("A-cont");
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual([]);
        c.dispose(r, true);
        expect(log).toEqual(["A-abort", "A-fin", "B-abort", "B-fin", "B-clean", "A-clean", "root-clean"]);
        expect(r.is(Status.Disposed)).toBe(true);
        await settle();
        expect(log.length).toBe(7);
    });

    test("made in another node's run, it is scheduled: the run that asked finishes first", async () => {
        const trig = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.cleanup(() => log.push("spawn"));
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    log.push("never");
                });
            });
        });
        c.effect((cx) => {
            if (cx.get(trig) === 1) {
                cx.dispose(r, true);
                log.push("asked");
            }
        });
        c.set(trig, 1);
        expect(log).toEqual(["asked", "spawn", "root"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["asked", "spawn", "root"]);
    });

    test("made in a cleanup of another root's dispose, it is scheduled: the cleanup that asked finishes first", () => {
        const log: string[] = [];
        const held = c.root((r) => {
            r.cleanup(() => log.push("held"));
            shielded(r, new Promise(() => {}), log, "s");
        });
        const other = c.root((r) => {
            r.cleanup(() => {
                r.dispose(held, true);
                log.push("other");
            });
        });
        c.dispose(other);
        expect(log).toEqual(["other", "clean:s", "held"]);
        expect(held.is(Status.Disposed)).toBe(true);
    });

    test("made in a compute pulled by get() at idle, it frees the waiting owner, which re-runs after the compute's run", () => {
        const z = c.signal(0);
        const log: string[] = [];
        let S!: Spawn;
        c.root((r) => {
            r.effect((cx) => {
                log.push("A" + cx.get(z));
                if (cx.get(z) === 0) {
                    S = cx.spawn((cx2) => {
                        cx2.shield(true);
                        cx2.suspend(new Promise(() => {}), () => { });
                    });
                }
            });
        });
        c.set(z, 1);
        const k = c.compute((cx) => {
            log.push("k-start");
            cx.dispose(S, true);
            log.push("k-end");
            return 1;
        }, void 0, Mode.Lazy);
        c.peek(k);
        expect(log).toEqual(["A0", "k-start", "k-end", "A1"]);
    });

    test("made in a batch, it is applied when the batch ends, and the batch's writes skip the tree", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => log.push("e" + cx.get(s)));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => log.push("clean"));
                cx.suspend(new Promise(() => {}), () => { });
            });
        });
        c.batch(() => {
            c.set(s, 1);
            c.dispose(r, true);
            expect(r.is(Status.Disposed)).toBe(false);
        });
        expect(r.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["e0", "clean"]);
    });

    test("dispose() and dispose(true) in one batch, in either order: one forced teardown", async () => {
        const d = deferred();
        const log: string[] = [];
        const make = (name: string) => c.root((r) => {
            r.cleanup(() => log.push(name));
            shielded(r, d.promise, log, name);
        });
        const r1 = make("a");
        const r2 = make("b");
        c.batch(() => {
            c.dispose(r1);
            c.dispose(r1, true);
            c.dispose(r2, true);
            c.dispose(r2);
        });
        expect(log).toEqual(["clean:a", "a", "clean:b", "b"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["clean:a", "a", "clean:b", "b"]);
    });

    test("of one shielded spawn, it keeps a waiting root held by another shield", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const log: string[] = [];
        let s1;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            s1 = shielded(r, d1.promise, log, "s1");
            shielded(r, d2.promise, log, "s2");
        });
        c.dispose(r);
        c.dispose(s1, true);
        expect(log).toEqual(["clean:s1"]);
        expect(r.is(Status.Disposed)).toBe(false);
        d1.resolve();
        await settle();
        expect(log).toEqual(["clean:s1"]);
        d2.resolve();
        await settle();
        expect(log).toEqual(["clean:s1", "end:s2", "clean:s2", "root"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("of the only held child of a waiting root, it tears the whole root down now, in order", () => {
        const log: string[] = [];
        let mid;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => cx.cleanup(() => log.push("first")));
            mid = r.effect((cx) => {
                cx.cleanup(() => log.push("mid"));
                shielded(cx, new Promise(() => {}), log, "s");
            });
            r.effect((cx) => cx.cleanup(() => log.push("last")));
        });
        c.dispose(r);
        expect(log).toEqual([]);
        c.dispose(mid, true);
        expect(r.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["clean:s", "mid", "last", "first", "root"]);
    });

    test("of a frozen sibling that is not held, while the root waits: it goes now, once, and the root still waits", async () => {
        const d = deferred();
        const log: string[] = [];
        let sib;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            sib = r.effect((cx) => cx.cleanup(() => log.push("sib")));
            shielded(r, d.promise, log, "s");
        });
        c.dispose(r);
        c.dispose(sib, true);
        expect(log).toEqual(["sib"]);
        expect(r.is(Status.Disposed)).toBe(false);
        d.resolve();
        await settle();
        expect(log).toEqual(["sib", "end:s", "clean:s", "root"]);
    });

    test("of a middle owner with nested shields: inner cleanups first, each once, and the root lives on", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const log: string[] = [];
        let mid;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            mid = r.effect((cx) => {
                cx.cleanup(() => log.push("mid"));
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.cleanup(() => log.push("outerSpawn"));
                    cx2.spawn((cx3) => {
                        cx3.shield(true);
                        cx3.cleanup(() => log.push("innerSpawn"));
                        cx3.suspend(d2.promise, () => {
                            log.push("innerEnd");
                        });
                    });
                    cx2.suspend(d1.promise, () => {
                        log.push("outerEnd");
                    });
                });
            });
        });
        c.dispose(mid, true);
        expect(log).toEqual(["innerSpawn", "outerSpawn", "mid"]);
        d1.resolve();
        d2.resolve();
        await settle();
        expect(log).toEqual(["innerSpawn", "outerSpawn", "mid"]);
        c.dispose(r);
        expect(log).toEqual(["innerSpawn", "outerSpawn", "mid", "root"]);
    });

    test("of the root from its shielded step while the root waits: the step finishes first, then one teardown, and its next suspend never calls back", async () => {
        const d = deferred();
        const log: string[] = [];
        let r;
        r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.finalize(() => log.push("fin"));
                cx.cleanup(() => log.push("clean"));
                cx.suspend(d.promise, () => {
                    cx.dispose(r, true);
                    log.push("after:" + cx.controller().signal.aborted);
                    cx.suspend(tick(), () => {
                        log.push("never");
                    });
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual([]);
        d.resolve();
        await settle();
        /** A step is a run: a dispose made in it is scheduled until it returns. */
        expect(log).toEqual(["after:false", "fin", "clean", "root"]);
        await settle();
        expect(log).toEqual(["after:false", "fin", "clean", "root"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("after it, the step's context is ended: its c.cleanup() runs at once and c.effect() throws", async () => {
        const d = deferred();
        const log = [];
        let r;
        let ended = null;
        r = c.root((r) => {
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    cx.dispose(r, true);
                    // oxlint-disable-next-line anod/no-context-escape -- what an ended step context does
                    ended = cx;
                });
            });
        });
        d.resolve();
        await settle();
        expect(r.is(Status.Disposed)).toBe(true);
        ended!.cleanup(() => log.push("late"));
        try {
            ended!.effect(() => log.push("never"));
        } catch (e) {
            log.push("effect threw");
        }
        expect(log).toEqual(["late", "effect threw"]);
    });

    test("from a finalizer of the last shield of a waiting disposal: one teardown", async () => {
        const d = deferred();
        const log: string[] = [];
        let r;
        r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => log.push("spawn"));
                cx.finalize(() => {
                    log.push("fin");
                    cx.dispose(r, true);
                });
                cx.suspend(d.promise, () => {
                    log.push("end");
                });
            });
        });
        c.dispose(r);
        expect(r.is(Status.Disposed)).toBe(false);
        d.resolve();
        await settle();
        expect(log).toEqual(["end", "fin", "spawn", "root"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("of a root from its own cleanup during a plain teardown is a no-op", () => {
        const log: string[] = [];
        let r;
        r = c.root((r) => {
            r.effect((cx) => cx.cleanup(() => log.push("e")));
            r.cleanup(() => {
                r.dispose(r, true);
                log.push("r");
            });
        });
        c.dispose(r);
        expect(log).toEqual(["e", "r"]);
    });

    /**
     * dispose(true) runs the teardown at idle: the writes of its cleanups
     * are queued until it has finished, so no node of the tree runs for
     * them, the same as with a plain dispose().
     */
    test("the writes of its cleanups land once the whole teardown is done, and re-run nothing in the tree", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => log.push("in:" + cx.get(a)));
            r.effect((cx) => cx.cleanup(() => cx.set(a, 1)));
            r.effect((cx) => cx.cleanup(() => cx.batch(() => cx.set(b, 1))));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(new Promise(() => {}), () => { });
            });
        });
        const out = c.effect((cx) => log.push("out:" + cx.get(a) + ":" + cx.get(b)));
        c.dispose(r, true);
        expect(log).toEqual(["in:0", "out:0:0", "out:1:1"]);
        c.dispose(out);
    });

    test("a throwing cleanup goes to the root's handler after the root's cleanups, or is thrown once the disposal has finished", () => {
        const log: string[] = [];
        const make = (handle: boolean) => c.root((r) => {
            if (handle) {
                r.recover((e) => log.push("rec:" + e.error));
            }
            r.cleanup(() => log.push("root"));
            r.effect((cx) => cx.cleanup(() => {
                throw "bad";
            }));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(new Promise(() => {}), () => { });
            });
        });
        c.dispose(make(true), true);
        expect(log).toEqual(["root", "rec:bad"]);
        log.length = 0;
        const r2 = make(false);
        const err = thrown(() => c.dispose(r2, true));
        expect(log).toEqual(["root"]);
        expect(err.error).toBe("bad");
        expect(r2.is(Status.Disposed)).toBe(true);
    });
});

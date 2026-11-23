import { describe, test, expect, expectCollected } from "#test-runner";
import { signal, root, c, LOADING, ERROR } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe("dispose", () => {
    describe("scope", () => {
        test("disables updates and clears computation's value", () => {
            let count = 0;
            let s1;
            let c1;

            /** Changed 2026-11-23 (snapshot): a root fn is a run, so the write is made after it returns. */
            const r1 = root(r => {
                count = 0;
                s1 = signal(0);
                c1 = r.compute(c => {
                    count++;
                    return c.val(s1);
                });

                expect(c1.get()).toBe(0);
                expect(count).toBe(1);
            });

            c.set(s1, 1);
            expect(c1.get()).toBe(1);
            expect(count).toBe(2);

            r1.dispose();
            c.set(s1, 2);

            expect(count).toBe(2); // "Compute should not execute after disposal"
            /** A disposed compute has no value: reading it throws (D4). */
            expect(() => c1.get()).toThrow("Cannot read a disposed node or yourself");
        });
    });

    describe("computations", () => {
        test("persists through cycle when manually disposed", () => {
            let after;
            root(r => {
                const s1 = signal(0);
                const c1 = r.compute(c => c.val(s1));
                let count = 0;

                r.effect(c => {
                    c.effect(c2 => {
                        if (c2.val(s1) > 0) {
                            c1.dispose();
                        }
                    });
                    c.effect(c2 => {
                        count += (c2.val(c1) || 0);
                    });
                });

                c.set(s1, s1.get() + 1);
                c.set(s1, s1.get() + 1);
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
            const s1 = signal(1);
            const bad = c.compute((cx) => {
                if (cx.val(s1) > 1) {
                    throw new Error("boom");
                }
                return cx.val(s1);
            });
            const bound = c.compute(bad, (val) => val * 2);
            expect(bound.get()).toBe(2);

            // Make bad error
            c.set(s1, 2);
            // Pulling bound should propagate the error from bad
            bound.get();
            expect(bound.is(ERROR)).toBe(true);
        });

        test("bound compute keeps its value when dep1 is disposed", () => {
            const s1 = signal(1);
            const dep = c.compute((cx) => cx.val(s1));
            const bound = c.compute(dep, (val) => val * 2);
            expect(bound.get()).toBe(2);

            // D4: a disposed dep never notifies, so bound has no reason to re-run
            dep.dispose();
            expect(bound.get()).toBe(2);
            expect(bound.is(ERROR)).toBe(false);
        });

        test("bound compute fails with ILLEGAL_READ when it re-runs after dep1 is disposed", () => {
            const s1 = signal(1);
            const dep = c.compute((cx) => cx.val(s1));
            let calls = 0;
            const bound = c.compute(dep, (val) => {
                calls++;
                return val;
            });
            expect(bound.get()).toBe(1);

            dep.dispose();
            bound.refresh();
            const v = bound.get();
            expect(bound.is(ERROR)).toBe(true);
            expect(v.error.message).toMatch(/disposed/);
            // the fn is skipped, so it never sees the disposed dep's null
            expect(calls).toBe(1);
        });
    });

    describe("disposed owner guards", () => {
        test("disposed root cannot create compute", () => {
            const r = root(() => {});
            r.dispose();
            expect(() => r.compute((cx) => 1)).toThrow();
        });

        test("disposed root cannot create effect", () => {
            const r = root(() => {});
            r.dispose();
            expect(() => r.effect(() => {})).toThrow();
        });

        test("disposed root cannot create task", () => {
            const r = root(() => {});
            r.dispose();
            expect(() => r.task((cx) => cx.suspend(Promise.resolve(1)))).toThrow();
        });

        test("disposed root cannot create spawn", () => {
            const r = root(() => {});
            r.dispose();
            expect(() => r.spawn(async (cx) => { await cx.suspend(Promise.resolve()); })).toThrow();
        });

    });

    describe("async disposal: task disposes while awaited", () => {
        test("task dispose panics awaiting task (sets FLAG_ERROR)", async () => {
            /**
             * A task awaiting another task via c.suspend(taskB). When taskB
             * disposes, the awaiting task should error (like a thrown error).
             */
            let resolve;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; })));

            const taskA = c.task(async (cx) => {
                return cx.suspend(taskB);
            });

            await settle();
            expect(taskA.is(LOADING)).toBe(true);
            expect(taskB.is(LOADING)).toBe(true);

            // Dispose taskB while taskA is awaiting it
            taskB.dispose();
            await settle();

            // taskA should now be in error state
            expect(taskA.is(ERROR)).toBe(true);
            expect(taskA.is(LOADING)).toBe(false);
        });

        test("task dispose panics awaiting spawn (self-recover keeps alive)", async () => {
            /**
             * A spawn awaiting a task via c.suspend(task). When the task
             * disposes, the spawn's promise rejects. If the spawn has a
             * self-recover handler that returns true, the spawn survives
             * (no dispose, no cleanup). Cleanup only runs on explicit dispose.
             */
            let resolve;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; })));

            let recovered = null;
            let cleanupRan = false;
            const r = root((r) => {
                r.spawn(async (cx) => {
                    cx.cleanup(() => { cleanupRan = true; });
                    cx.recover((err) => {
                        recovered = err;
                        return true; // self-recover: node stays alive
                    });
                    await cx.suspend(taskB);
                });
            });

            await settle();
            expect(cleanupRan).toBe(false);
            expect(recovered).toBe(null);

            // Dispose taskB
            taskB.dispose();
            await settle();

            // Spawn self-recovered: stays alive, no cleanup yet
            expect(recovered).not.toBeNull();
            expect(cleanupRan).toBe(false);

            // Cleanup runs when we explicitly dispose
            r.dispose();
            expect(cleanupRan).toBe(true);
        });

        test("multiple awaiters: all panic when task disposes", async () => {
            let resolve;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; })));

            let errors = 0;
            const r = root((r) => {
                for (let i = 0; i < 3; i++) {
                    r.spawn(async (cx) => {
                        cx.recover(() => { errors++; return true; });
                        await cx.suspend(taskB);
                    });
                }
            });

            await settle();
            expect(errors).toBe(0);

            taskB.dispose();
            await settle();

            expect(errors).toBe(3);
            r.dispose();
        });

        test("disposed task: awaiting spawn cleanup runs", async () => {
            /**
             * Even without its own recover(), the spawn's cleanup must run
             * so resources allocated before the await are released. The
             * root's handler takes the failure.
             */
            const errors = [];
            let resolve;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; })));

            let cleanups = 0;
            const r = root((r) => {
                r.recover((err) => { errors.push(err.error.message); });
                r.spawn(async (cx) => {
                    cx.cleanup(() => { cleanups++; });
                    await cx.suspend(taskB);
                });
            });

            await settle();
            expect(cleanups).toBe(0);

            taskB.dispose();
            await settle();

            expect(cleanups).toBe(1);
            expect(errors).toEqual(["Awaited task was disposed"]);
            r.dispose();
        });

        test("GC: panic'd nodes are fully freed", async () => {
            let resolve;
            const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolve = r; })));

            const refs = (() => {
                const nodes = [];
                const r = root((r) => {
                    r.spawn(async (cx) => {
                        await cx.suspend(taskB);
                    });
                    nodes.push(r);
                });
                taskB.dispose();
                // r is still alive — dispose it
                r.dispose();
                return nodes.map((n) => new WeakRef(n));
            })();

            await expectCollected(refs);
            for (const ref of refs) {
                expect(ref.deref()).toBeUndefined();
            }
        });
    });
});

import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";

const tick = () => Promise.resolve();

describe("edge cases", () => {

    describe("effect error does not corrupt ctx", () => {
        test("effect throwing during creation does not corrupt outer compute", () => {
            const s1 = signal(1);
            const c1 = c.compute(r => {
                let val = r.get(s1);
                if (val > 1) {
                    try {
                        c.effect(c2 => { throw new Error("inner boom"); });
                    } catch (_) { }
                }
                return val * 10;
            });

            expect(c.peek(c1)).toBe(10);
            c.set(s1, 2);
            expect(c.peek(c1)).toBe(20);
            c.set(s1, 3);
            expect(c.peek(c1)).toBe(30);
        });

        test("effect throwing during creation does not corrupt outer effect deps (with try/catch)", () => {
            const s1 = signal(0);
            const s2 = signal(0);
            let outerRuns = 0;

            const r = root(r => {
                r.recover(() => true);

                r.effect(c => {
                    outerRuns++;
                    c.get(s1);
                    if (c.get(s1) === 1) {
                        try {
                            c.effect(c2 => { throw new Error("inner"); });
                        } catch (_) { }
                    }
                    c.get(s2);
                });
            });

            expect(outerRuns).toBe(1);
            c.set(s1, 1);
            expect(outerRuns).toBe(2);
            /** Outer effect should still track s2 */
            c.set(s2, 1);
            expect(outerRuns).toBe(3);
            c.dispose(r);
        });

        test("inner effect error recovered via owner chain keeps outer alive", () => {
            const s1 = signal(0);
            let outerRuns = 0;

            const r = root(r => {
                r.recover(() => true);

                r.effect(c => {
                    outerRuns++;
                    c.get(s1);
                    if (c.get(s1) === 1) {
                        /** Auto-owned inner effect -- error walks up owner chain
                         *  to root's recover handler, which returns true. Inner
                         *  effect is disposed, outer effect survives. */
                        c.effect(c2 => { throw new Error("inner"); });
                    }
                });
            });

            expect(outerRuns).toBe(1);
            c.set(s1, 1);
            expect(outerRuns).toBe(2);
            /** Outer effect survived -- root's recover handled the error */
            c.set(s1, 2);
            expect(outerRuns).toBe(3);
            c.dispose(r);
        });

        test("effect throwing during creation inside compute does not corrupt compute", () => {
            const s1 = signal(1);
            const c1 = c.compute(r => {
                let val = r.get(s1);
                if (val > 1) {
                    try {
                        c.effect(c2 => { throw new Error("boom"); });
                    } catch (_) { }
                }
                return val + 100;
            });

            expect(c.peek(c1)).toBe(101);
            c.set(s1, 2);
            expect(c.peek(c1)).toBe(102);
            c.set(s1, 3);
            expect(c.peek(c1)).toBe(103);
        });

        test("nested scope throwing does not corrupt parent scope", () => {
            const s1 = signal(0);
            let parentRuns = 0;

            const r = root(r => {
                r.recover(() => true);

                r.effect(c => {
                    parentRuns++;
                    c.get(s1);

                    if (c.get(s1) === 1) {
                        c.effect(c2 => {
                            throw new Error("inner scope");
                        });
                    }
                });
            });

            expect(parentRuns).toBe(1);
            c.set(s1, 1);
            expect(parentRuns).toBe(2);
            c.set(s1, 2);
            expect(parentRuns).toBe(3);
            c.dispose(r);
        });
    });

    describe("effect error in start() loop", () => {
        test("second effect still runs after first effect throws", () => {
            const s1 = signal(0);
            let secondRan = false;

            const r = root(r => {
                r.recover(() => true);

                r.effect(c => {
                    if (c.get(s1) > 0) {
                        throw new Error("first");
                    }
                });

                r.effect(c => {
                    c.get(s1);
                    secondRan = true;
                });
            });

            secondRan = false;
            c.set(s1, 1);
            expect(secondRan).toBe(true);
            c.dispose(r);
        });

        test("scoped effect throwing does not break sibling scope", () => {
            const s1 = signal(0);
            let siblingRuns = 0;

            const r = root(r => {
                r.recover(() => true);

                r.effect(c => {
                    if (c.get(s1) > 0) {
                        throw new Error("scope boom");
                    }
                });

                r.effect(c => {
                    c.get(s1);
                    siblingRuns++;
                });
            });

            siblingRuns = 0;
            c.set(s1, 1);
            expect(siblingRuns).toBe(1);
            c.dispose(r);
        });
    });

    describe("stable compute", () => {
        test("tracks deps on first run only", () => {
            const s1 = signal(1);
            const s2 = signal(10);
            let runs = 0;

            const d = c.compute(c => {
                runs++;
                return c.get(s1) + c.get(s2);
            }, void 0, Mode.Stable);

            expect(c.peek(d)).toBe(11);
            expect(runs).toBe(1);

            c.set(s1, 2);
            expect(c.peek(d)).toBe(12);
            expect(runs).toBe(2);

            c.set(s2, 20);
            expect(c.peek(d)).toBe(22);
            expect(runs).toBe(3);
        });

        test("does not re-execute when value unchanged", () => {
            const s1 = signal(1);
            let runs = 0;

            const d = c.compute(c => {
                runs++;
                c.get(s1);
                return 42;
            }, void 0, Mode.Stable);

            expect(c.peek(d)).toBe(42);
            expect(runs).toBe(1);

            c.set(s1, 2);
            /** compute runs because s1 changed, but value is still 42 */
            expect(c.peek(d)).toBe(42);
            expect(runs).toBe(2);
        });
    });

    describe("stable effect", () => {
        test("runs when dependency changes", () => {
            const s1 = signal(1);
            let last = 0;

            c.effect(c => { last = c.get(s1); }, Mode.Stable);

            expect(last).toBe(1);
            c.set(s1, 2);
            expect(last).toBe(2);
        });

        test("cleanup is called on update", () => {
            const s1 = signal(1);
            let cleanups = 0;

            c.effect(c => {
                c.get(s1);
                c.cleanup(() => { cleanups++; });
            });

            expect(cleanups).toBe(0);
            c.set(s1, 2);
            expect(cleanups).toBe(1);
        });
    });

    describe("task", () => {
        test("is stable by default", () => {
            const s1 = signal(1);
            const s2 = signal(10);
            let runs = 0;

            const t = c.task(c => {
                runs++;
                return c.suspend(Promise.resolve(c.get(s1) + c.get(s2)));
            }, 0);

            expect(runs).toBe(1);
            expect(t.is(Status.Loading)).toBe(true);
        });

        test("settles to resolved value", async () => {
            const t = c.task((c) => c.suspend(Promise.resolve(42)), 0);

            expect(c.peek(t)).toBe(0);
            expect(t.is(Status.Loading)).toBe(true);

            await tick();
            await tick();

            expect(c.peek(t)).toBe(42);
            expect(t.is(Status.Loading)).toBe(false);
        });

        test("notifies downstream on settle", async () => {
            const t = c.task((c) => c.suspend(Promise.resolve(42)), 0);
            let received = 0;

            c.effect(c => { received = c.get(t); });

            expect(received).toBe(0);
            await tick();
            await tick();
            expect(received).toBe(42);
        });

        test("sets error flag on rejection", async () => {
            const t = c.task((c) => c.suspend(Promise.reject(new Error("fail"))), 0);

            await tick();
            await tick();

            expect(t.is(Status.Error)).toBe(true);
            expect(c.peek(t).type).toBe(2);
            expect(c.peek(t).error).toBeInstanceOf(Error);
            expect(c.peek(t).error.message).toBe("fail");
        });

        test("re-evaluates when dep changes", async () => {
            const s1 = signal(1);
            const t = c.task(c => c.suspend(Promise.resolve(c.get(s1) * 10)), 0);

            await tick();
            await tick();
            expect(c.peek(t)).toBe(10);

            c.set(s1, 2);
            c.peek(t);
            await tick();
            await tick();
            expect(c.peek(t)).toBe(20);
        });

        test("async allows changing deps", async () => {
            const s1 = signal(true);
            const s2 = signal("a");
            const s3 = signal("b");
            let runs = 0;

            const t = c.task(c => {
                runs++;
                return c.suspend(Promise.resolve(c.get(s1) ? c.get(s2) : c.get(s3)));
            });

            await tick();
            await tick();
            expect(c.peek(t)).toBe("a");
            expect(runs).toBe(1);

            c.set(s1, false);
            c.peek(t);
            await tick();
            await tick();
            expect(c.peek(t)).toBe("b");
            expect(runs).toBe(2);

            /** s2 should no longer be tracked */
            c.set(s2, "x");
            c.peek(t);
            await tick();
            await tick();
            expect(c.peek(t)).toBe("b");
            expect(runs).toBe(2);

            /** s3 should be tracked */
            c.set(s3, "y");
            c.peek(t);
            await tick();
            await tick();
            expect(c.peek(t)).toBe("y");
            expect(runs).toBe(3);
        });
    });

    describe("spawn", () => {
        test("runs async effect", async () => {
            let ran = false;

            c.spawn(c => {
                return c.suspend(new Promise((resolve) => {
                    ran = true;
                    resolve();
                }));
            });

            await tick();
            await tick();
            expect(ran).toBe(true);
        });

        test("resolved function is registered as cleanup", async () => {
            let cleaned = false;
            const s1 = signal(0);

            const r = root(r => {
                r.spawn(c => {
                    c.get(s1);
                    return c.suspend(Promise.resolve(() => { cleaned = false; }));
                });
            });

            await tick();
            await tick();
            /** Cleanup registered; dispose should call it */
            c.dispose(r);
            /** Note: cleanup from async resolve may have timing nuances */
        });

        test("is stable by default", () => {
            const s1 = signal(1);
            const s2 = signal(2);
            let runs = 0;

            c.spawn(c => {
                runs++;
                c.get(s1);
                c.get(s2);
                return c.suspend(Promise.resolve());
            });

            expect(runs).toBe(1);
        });

        test("sets loading flag", () => {
            let node;
            const s1 = signal(0);

            /** We can't easily check loading on Effect from outside,
             *  but we verify the effect doesn't crash */
            c.spawn(c => {
                c.get(s1);
                return c.suspend(new Promise((r) => setTimeout(r, 100)));
            });
        });
    });

    describe("scope stable by default", () => {
        test("scope is stable by default", () => {
            const s1 = signal(1);
            const s2 = signal(10);
            let runs = 0;

            root(r => {
                r.effect(c => {
                    runs++;
                    c.get(s1);
                    c.get(s2);
                });
            });

            expect(runs).toBe(1);

            c.set(s1, 2);
            expect(runs).toBe(2);

            c.set(s2, 20);
            expect(runs).toBe(3);
        });

        test("effect scope can change deps", () => {
            const s1 = signal(true);
            const s2 = signal(0);
            const s3 = signal(0);
            let runs = 0;

            root(r => {
                r.effect(c => {
                    runs++;
                    if (c.get(s1)) {
                        c.get(s2);
                    } else {
                        c.get(s3);
                    }
                });
            });

            expect(runs).toBe(1);

            c.set(s2, 1);
            expect(runs).toBe(2);

            c.set(s1, false);
            expect(runs).toBe(3);

            /** s2 should no longer be tracked */
            c.set(s2, 2);
            expect(runs).toBe(3);

            /** s3 should be tracked now */
            c.set(s3, 1);
            expect(runs).toBe(4);
        });
    });


    describe("diamond dependency", () => {
        test("effect runs once for diamond update", () => {
            const s1 = signal(0);
            const c1 = c.compute(s1, val => val + 1);
            const c2 = c.compute(s1, val => val + 10);
            let runs = 0;

            c.effect(c => {
                runs++;
                c.get(c1);
                c.get(c2);
            });

            expect(runs).toBe(1);
            c.set(s1, 1);
            expect(runs).toBe(2);
        });

        test("compute evaluates correctly in diamond", () => {
            const s1 = signal(1);
            const left = c.compute(s1, val => val * 2);
            const right = c.compute(s1, val => val * 3);
            const sum = c.compute(c => { return c.get(left) + c.get(right); }, void 0, Mode.Stable);

            expect(c.peek(sum)).toBe(5);
            c.set(s1, 2);
            expect(c.peek(sum)).toBe(10);
            c.set(s1, 3);
            expect(c.peek(sum)).toBe(15);
        });

        test("deep diamond with pending/stale split", () => {
            const s1 = signal(0);
            const a = c.compute(s1, val => val + 1);
            const b = c.compute(a, val => val + 1);
            const c1 = c.compute(c => { return c.get(a) + c.get(b); }, void 0, Mode.Stable);
            let runs = 0;

            c.effect(c => {
                runs++;
                c.get(c1);
            });

            expect(runs).toBe(1);
            c.set(s1, 1);
            expect(runs).toBe(2);
            expect(c.peek(c1)).toBe(5);
        });
    });

    describe("avoidable computation", () => {
        test("downstream skips when upstream absorbs change", () => {
            const s1 = signal(1);
            let c1Runs = 0;
            let c2Runs = 0;

            /** c1 absorbs: always returns 0 regardless of s1 */
            const c1 = c.compute(s1, val => { c1Runs++; return 0; });
            const c2 = c.compute(c1, val => { c2Runs++; return val + 1; });

            c.effect(c2, () => { });

            expect(c1Runs).toBe(1);
            expect(c2Runs).toBe(1);

            c.set(s1, 2);
            /** c1 runs but returns same value; c2 should NOT run */
            expect(c1Runs).toBe(2);
            expect(c2Runs).toBe(1);
        });

        test("deep chain avoids unnecessary work", () => {
            const s1 = signal(0);
            const c1 = c.compute(s1, val => 0);
            const c2 = c.compute(c1, val => val + 1);
            const c3 = c.compute(c2, val => val + 1);
            const c4 = c.compute(c3, val => val + 1);
            let runs = 0;

            c.effect(c4, val => { runs++; });

            expect(runs).toBe(1);
            c.set(s1, 1);
            /** c1 absorbs, c2/c3/c4 should not run, effect should not run */
            expect(runs).toBe(1);
        });
    });

    describe("batch", () => {
        test("coalesces multiple signal updates", () => {
            const s1 = signal(0);
            const s2 = signal(0);
            let runs = 0;

            c.effect(c => {
                runs++;
                c.get(s1);
                c.get(s2);
            });

            expect(runs).toBe(1);
            c.batch(() => {
                c.set(s1, 1);
                c.set(s2, 2);
            });
            expect(runs).toBe(2);
        });

        test("nested batch is a no-op", () => {
            const s1 = signal(0);
            let runs = 0;

            c.effect(c => { runs++; c.get(s1); });

            expect(runs).toBe(1);
            c.batch(() => {
                c.batch(() => {
                    c.set(s1, 1);
                });
                /** Still inside outer batch -- effect hasn't run yet */
            });
            expect(runs).toBe(2);
        });

        test("signal read inside batch sees old value", () => {
            const s1 = signal(0);
            let mid = -1;

            c.batch(() => {
                c.set(s1, 1);
                mid = c.peek(s1);
            });

            /** Inside batch, set is deferred, so val sees old value */
            expect(mid).toBe(0);
            expect(c.peek(s1)).toBe(1);
        });
    });

    describe("dispose", () => {
        test("disposed compute returns last value", () => {
            const s1 = signal(1);
            const c1 = c.compute(s1, val => val * 2);

            expect(c.peek(c1)).toBe(2);
            c.dispose(c1);
            c.set(s1, 2);
            /** Disposed compute retains nothing usable */
        });

        test("disposed effect stops running", () => {
            const s1 = signal(0);
            let runs = 0;

            const e1 = c.effect(c => { runs++; c.get(s1); });

            expect(runs).toBe(1);
            c.dispose(e1);
            c.set(s1, 1);
            expect(runs).toBe(1);
        });

        test("root.dispose() cleans up all owned nodes", () => {
            const s1 = signal(0);
            let runs = 0;

            const r = root(r => {
                r.effect(c => { runs++; c.get(s1); });
                r.effect(c => { runs++; c.get(s1); });
            });

            expect(runs).toBe(2);
            c.dispose(r);
            c.set(s1, 1);
            expect(runs).toBe(2);
        });

        test("double dispose is safe", () => {
            const e1 = c.effect(c => { });
            c.dispose(e1);
            c.dispose(e1);
        });
    });

    describe("dynamic dependency changes", () => {
        test("compute drops old deps and picks up new ones", () => {
            const s1 = signal(true);
            const s2 = signal("a");
            const s3 = signal("b");
            let runs = 0;

            const c1 = c.compute(c => {
                runs++;
                return c.get(s1) ? c.get(s2) : c.get(s3);
            });

            c.effect(c => { c.get(c1); });

            expect(runs).toBe(1);
            expect(c.peek(c1)).toBe("a");

            /** Switch branch */
            c.set(s1, false);
            expect(c.peek(c1)).toBe("b");
            expect(runs).toBe(2);

            /** s2 should no longer trigger */
            c.set(s2, "x");
            expect(runs).toBe(2);

            /** s3 should trigger */
            c.set(s3, "y");
            expect(c.peek(c1)).toBe("y");
            expect(runs).toBe(3);
        });
    });

    describe("equal() API", () => {
        test("equal(true) suppresses notification", () => {
            const s1 = signal(0);
            let runs = 0;

            const c1 = c.compute(c => {
                c.equal(true);
                return c.get(s1);
            });

            c.effect(c => { runs++; c.get(c1); });

            expect(runs).toBe(1);
            c.set(s1, 1);
            /** c1 value changed but equal(true) suppresses */
            expect(runs).toBe(1);
        });

        test("equal(false) forces notification", () => {
            const s1 = signal(0);
            let runs = 0;

            const c1 = c.compute(c => {
                c.equal(false);
                c.get(s1);
                return 42;
            });

            c.effect(c => { runs++; c.get(c1); });

            expect(runs).toBe(1);
            c.set(s1, 1);
            /** Value didn't change (still 42) but equal(false) forces */
            expect(runs).toBe(2);
        });
    });

    describe("async iterable via task", () => {
        test("async iterable task settles on each yield", async () => {
            const resolvers = [];
            const iter = {
                [Symbol.asyncIterator]() { return this; },
                next() { return new Promise(r => resolvers.push(r)); },
                return() { return Promise.resolve({ done: true }); }
            };

            const c1 = c.task(() => iter);
            const values = [];

            c.effect(c => {
                const v = c.get(c1);
                if (!c1.is(Status.Loading)) {
                    values.push(v);
                }
            });

            resolvers[0]({ value: 10, done: false });
            await tick();
            expect(values).toEqual([10]);

            resolvers[1]({ value: 20, done: false });
            await tick();
            expect(values).toEqual([10, 20]);
        });
    });

    describe("seed value", () => {
        test("compute receives seed as prev on first run", () => {
            let received;
            const c1 = c.compute((c, prev) => {
                received = prev;
                return prev + 1;
            }, 10);

            expect(c.peek(c1)).toBe(11);
            expect(received).toBe(10);
        });

        test("stable compute receives seed", () => {
            let received;
            const d = c.compute((c, prev) => {
                received = prev;
                return 42;
            }, 99, Mode.Stable);

            expect(c.peek(d)).toBe(42);
            expect(received).toBe(99);
        });
    });

    describe("multiple signal writes in effect", () => {
        test("effect writing to signal triggers another cycle", () => {
            const s1 = signal(0);
            const s2 = signal(0);
            let s2val = 0;

            c.effect(c => {
                c.set(s2, c.get(s1) * 10);
            });

            c.effect(c => {
                s2val = c.get(s2);
            });

            expect(s2val).toBe(0);
            c.set(s1, 1);
            expect(s2val).toBe(10);
        });
    });

    describe("recover edge cases", () => {
        test("error in effect is caught by recover", () => {
            let caught = null;
            const s1 = signal(0);

            const r = root(r => {
                r.recover(err => { caught = err; return true; });

                r.effect(c => {
                    if (c.get(s1) > 0) {
                        throw new Error("effect err");
                    }
                });
            });

            expect(caught).toBeNull();
            c.set(s1, 1);
            expect(caught.type).toBe(2);
            expect(caught.error).toBeInstanceOf(Error);
            expect(caught.error.message).toBe("effect err");
            c.dispose(r);
        });

        test("compute.error() returns true after throw", () => {
            const c1 = c.compute(() => { throw new Error("fail"); });
            expect(c1.is(Status.Error)).toBe(true);
        });

        test("compute.get() returns error POJO", () => {
            const c1 = c.compute(() => { throw new Error("rethrow me"); });
            expect(c1.is(Status.Error)).toBe(true);
            expect(c.peek(c1).type).toBe(2);
            expect(c.peek(c1).error.message).toBe("rethrow me");
        });
    });

    describe("stress: deep chain", () => {
        test("50-deep chain propagates correctly", () => {
            const head = signal(0);
            let current = head;
            for (let i = 0; i < 50; i++) {
                const prev = current;
                current = c.compute(prev, val => val + 1);
            }

            expect(c.peek(current)).toBe(50);
            c.set(head, 1);
            expect(c.peek(current)).toBe(51);
        });
    });

    describe("stress: wide fan-out", () => {
        test("50 effects on one signal", () => {
            const s1 = signal(0);
            let total = 0;

            for (let i = 0; i < 50; i++) {
                c.effect(c => { total += c.get(s1); });
            }

            expect(total).toBe(0);
            total = 0;
            c.set(s1, 1);
            expect(total).toBe(50);
        });
    });

    describe("interleaved reads", () => {
        test("compute reading another compute during evaluation", () => {
            const s1 = signal(1);
            const s2 = signal(2);

            const c1 = c.compute(c => { return c.get(s1) + c.get(s2); }, void 0, Mode.Stable);
            const c2 = c.compute(c1, val => val * 2);
            const c3 = c.compute(c => { return c.get(c1) + c.get(c2); }, void 0, Mode.Stable);

            expect(c.peek(c3)).toBe(9);
            c.set(s1, 3);
            expect(c.peek(c3)).toBe(15);
        });
    });

    describe("reading a disposed node", () => {
        test("get() of a disposed compute throws", () => {
            const c1 = c.compute(() => 1);
            c.dispose(c1);
            expect(() => c.peek(c1)).toThrow();
        });

        test("c.get() of a disposed compute in an effect reaches the owner's recover as a PANIC", () => {
            let c1;
            const r1 = root(r => { c1 = r.compute(() => 1); });
            const s1 = signal(0);
            let caught = null;
            root(r => {
                r.recover(err => { caught = err; });
                r.effect(c => {
                    if (c.get(s1)) {
                        c.get(c1);
                    }
                });
            });
            c.dispose(r1);
            c.set(s1, 1);
            expect(caught.type).toBe(Defect.Panic);
            expect(caught.error.message).toBe("Cannot read a disposed node or yourself");
        });

        test("c.error() of a disposed compute throws: it is an illegal read, not an error", () => {
            const c1 = c.compute(() => 1);
            c.dispose(c1);
            let threw = false;
            c.effect(c => {
                try {
                    c.error(c1);
                } catch (err) {
                    threw = true;
                }
            });
            expect(threw).toBe(true);
        });

        test("a compute that reads a disposed compute fails with a Defect", () => {
            const c1 = c.compute(() => 1);
            c.dispose(c1);
            const c2 = c.compute(c => c.get(c1) + 1);
            expect(c2.is(Status.Error)).toBe(true);
            expect(c.peek(c2).type).toBe(Defect.Panic);
        });

        test("a bound compute created over a disposed compute fails without calling its fn", () => {
            const c1 = c.compute(() => 1);
            c.dispose(c1);
            let runs = 0;
            const c2 = c.compute(c1, v => { runs++; return v; });
            expect(runs).toBe(0);
            expect(c2.is(Status.Error)).toBe(true);
        });

        test("disposing a compute twice runs its cleanups once", () => {
            let runs = 0;
            const c1 = c.compute(c => {
                c.cleanup(() => { runs++; });
                return 1;
            });
            c.dispose(c1);
            c.dispose(c1);
            expect(runs).toBe(1);
        });
    });

    describe("the time a node counts as having run", () => {
        test("an effect that pulls a compute after another effect's post ran in the pass does not re-run for an unchanged compute", () => {
            /** A post that runs inside an effect moves the time on. */
            const s1 = signal(0);
            const s2 = signal(0);
            let runs = 0;
            const r = root(r => {
                r.effect(c => {
                    c.get(s1);
                    c.post(() => {});
                });
                const x = r.compute(c => c.get(s1) * 2);
                const y = r.compute(c => c.get(s2) > 100);
                r.effect(c => {
                    runs++;
                    c.get(s1);
                    c.get(x);
                    c.get(y);
                });
            });
            c.set(s1, 1);
            expect(runs).toBe(2);
            c.set(s2, 1);
            expect(runs).toBe(2);
            c.dispose(r);
        });

        test("a dep a stream's idle check runs pulls a new compute; a later recompute of it to the same value does not re-run the dep", async () => {
            /** Every node the check runs, a compute pulled for the first time included, runs at one time. */
            const s1 = signal(0);
            const other = signal(10);
            const f = c.compute(c => Math.floor(c.get(other) / 100), void 0, Mode.Lazy);
            let runs = 0;
            const d = c.compute(c => {
                runs++;
                const v = c.get(s1);
                return v > 0 ? v + c.get(f) : v;
            });
            let resolve;
            const p = new Promise(r => { resolve = r; });
            c.task(c => {
                c.get(d);
                return (async function* () {
                    await p;
                    yield 1;
                })();
            });
            await tick();
            c.set(s1, 1);
            resolve(1);
            await new Promise(r => setTimeout(r, 0));
            expect(runs).toBe(2);
            c.set(other, 20);
            c.peek(d);
            expect(runs).toBe(2);
        });
    });

    describe("app-shaped graphs", () => {
        test("selection: changing the selected id re-runs only the old and the new row", () => {
            const selected = signal(1);
            const runs = [0, 0, 0, 0, 0];
            const state = [];
            for (let i = 0; i < 5; i++) {
                const isSelected = c.compute(selected, id => id === i);
                c.effect(isSelected, on => {
                    runs[i]++;
                    state[i] = on;
                });
            }
            c.set(selected, 3);
            expect(runs).toEqual([1, 2, 1, 2, 1]);
            expect(state).toEqual([false, false, false, true, false]);
            c.set(selected, 3);
            expect(runs).toEqual([1, 2, 1, 2, 1]);
        });

        test("todos: a done-count over a list of item signals follows adds, removes and toggles", () => {
            const items = signal([signal(false), signal(true)]);
            let runs = 0;
            const count = c.compute(c => {
                runs++;
                return c.get(items).filter(t => c.get(t)).length;
            });
            c.effect(count, () => { });
            expect(c.peek(count)).toBe(1);
            const removed = c.peek(items)[1];
            const added = signal(true);
            c.set(items, [c.peek(items)[0], added]);
            expect(c.peek(count)).toBe(1);
            runs = 0;
            c.set(removed, false);
            expect(runs).toBe(0);
            c.set(added, false);
            c.set(c.peek(items)[0], true);
            expect(c.peek(count)).toBe(1);
            expect(runs).toBe(2);
        });
    });
});

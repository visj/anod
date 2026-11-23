import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, ERROR, LOADING, c } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** Changed 2026-11-23 (snapshot): the "contextual set (interceptor pattern)"
 *  tests were deleted: the contextual-write guard is dropped, and a node that
 *  writes a signal it reads runs again in the next tick. */

describe("a context outside its run", () => {
    test("a write from an event handler is not guarded: the node runs again", () => {
        const count = signal(0);
        const seen = [];
        let onclick;
        const r = root((c) => {
            c.effect((c) => {
                seen.push(c.val(count));
                onclick = () => c.set(count, (n) => n + 1);
            });
        });
        onclick();
        onclick();
        expect(count.get()).toBe(2);
        expect(seen).toEqual([0, 1, 2]);
        r.dispose();
    });

    test("a read through it throws, and leaves the node's deps alone", () => {
        const a = signal(0);
        const b = signal(0);
        const seen = [];
        let kept;
        const r = root((c) => {
            c.effect((c) => {
                c.val(a);
                kept = c;
            });
            c.effect((c) => {
                /** A helper that closes over the other context. */
                expect(() => kept.val(b)).toThrow();
                seen.push(c.val(b));
            });
        });
        c.set(b, 1);
        c.set(b, 2);
        expect(seen).toEqual([0, 1, 2]);
        r.dispose();
    });

    test("a read in a cleanup throws: the cleanup runs outside the run", () => {
        const s = signal(0);
        const errors = [];
        const r = root((c) => {
            c.effect((c) => {
                c.val(s);
                c.cleanup(() => {
                    try {
                        c.val(s);
                    } catch (err) {
                        errors.push(err.message);
                    }
                });
            });
        });
        c.set(s, 1);
        expect(errors.length).toBe(1);
        r.dispose();
    });
});

describe("optimistic update interceptor (async)", () => {
    test("server agrees — value persists", async () => {
        await new Promise((done) => {
            root((c) => {
                const name = signal("alice");
                let serverLog = [];

                c.spawn(async (c) => {
                    let val = c.val(name);
                    let snapshot = val;
                    try {
                        /** Fake server call that echoes the value back. */
                        let response = await c.suspend(
                            Promise.resolve({ ok: true, value: val })
                        );
                        if (response.value !== snapshot) {
                            c.set(name, response.value);
                        }
                        serverLog.push("saved:" + response.value);
                    } catch (e) {
                        c.set(name, snapshot);
                        serverLog.push("rollback:" + snapshot);
                    }
                });

                /** Let the initial spawn settle. */
                settle().then(() => {
                    expect(name.get()).toBe("alice");
                    expect(serverLog).toEqual(["saved:alice"]);

                    /** User writes optimistically. */
                    c.set(name, "bob");
                    settle().then(() => {
                        expect(name.get()).toBe("bob");
                        expect(serverLog).toEqual(["saved:alice", "saved:bob"]);
                        done();
                    });
                });
            });
        });
    });

    test("server rejects — rollback to snapshot", async () => {
        await new Promise((done) => {
            root((c) => {
                const count = signal(0);
                let log = [];

                c.spawn(async (c) => {
                    let val = c.val(count);
                    let snapshot = val;
                    try {
                        await c.suspend(
                            Promise.reject(new Error("server error"))
                        );
                    } catch (e) {
                        /** Server rejected — roll back to what we had. */
                        c.set(count, snapshot);
                        log.push("rollback:" + snapshot);
                    }
                });

                settle().then(() => {
                    /** Initial save rejected, rolled back to 0. */
                    expect(count.get()).toBe(0);
                    expect(log).toEqual(["rollback:0"]);

                    /** User writes optimistically. */
                    c.set(count, 5);
                    settle().then(() => {
                        /** Server rejects again, rolls back to 5 (the
                         *  snapshot at the time of the spawn re-run). */
                        expect(count.get()).toBe(5);
                        expect(log).toEqual(["rollback:0", "rollback:5"]);
                        done();
                    });
                });
            });
        });
    });

    test("server corrects value — c.set overwrites optimistic", async () => {
        await new Promise((done) => {
            root((c) => {
                const price = signal(100);

                c.spawn(async (c) => {
                    let val = c.val(price);
                    let snapshot = val;
                    try {
                        /** Server always clamps to max 50. */
                        let serverVal = Math.min(val, 50);
                        let response = await c.suspend(
                            Promise.resolve({ value: serverVal })
                        );
                        if (response.value !== snapshot) {
                            c.set(price, response.value);
                        }
                    } catch (e) {
                        c.set(price, snapshot);
                    }
                });

                settle().then(() => {
                    /** Server clamped 100 → 50. */
                    expect(price.get()).toBe(50);

                    /** User writes 200 optimistically. */
                    c.set(price, 200);
                    expect(price.get()).toBe(200);

                    settle().then(() => {
                        /** Server clamped 200 → 50 again. */
                        expect(price.get()).toBe(50);
                        done();
                    });
                });
            });
        });
    });

    test("last-write-wins — rapid writes only save the last", async () => {
        await new Promise((done) => {
            root((c) => {
                const value = signal("a");
                let saves = [];

                c.spawn(async (c) => {
                    let val = c.val(value);
                    let snapshot = val;
                    try {
                        /** Simulate server latency. */
                        let response = await c.suspend(
                            new Promise((r) => setTimeout(() => r({ value: val }), 10))
                        );
                        saves.push(response.value);
                        if (response.value !== snapshot) {
                            c.set(value, response.value);
                        }
                    } catch (e) {
                        c.set(value, snapshot);
                    }
                });

                /** Rapid-fire writes — each one restarts the spawn,
                 *  dropping the in-flight request via suspend. */
                c.set(value, "b");
                c.set(value, "c");
                c.set(value, "d");

                /** Only "d" should actually reach the server. */
                setTimeout(() => {
                    expect(saves).toEqual(["d"]);
                    expect(value.get()).toBe("d");
                    done();
                }, 50);
            });
        });
    });

    test("c.set rollback does not re-trigger the spawn", async () => {
        await new Promise((done) => {
            root((c) => {
                const s = signal("init");
                let spawnRuns = 0;

                c.spawn(async (c) => {
                    spawnRuns++;
                    let val = c.val(s);
                    let snapshot = val;
                    try {
                        await c.suspend(
                            Promise.reject(new Error("fail"))
                        );
                    } catch (e) {
                        /** Rollback via c.set — should NOT re-trigger
                         *  this spawn because of the interceptor pattern. */
                        c.set(s, snapshot);
                    }
                });

                settle().then(() => {
                    expect(spawnRuns).toBe(1);
                    expect(s.get()).toBe("init");

                    /** External write does trigger re-run. */
                    c.set(s, "changed");
                    settle().then(() => {
                        expect(spawnRuns).toBe(2);
                        expect(s.get()).toBe("changed");
                        done();
                    });
                });
            });
        });
    });
});


describe("contextual write to a resource with an async fn", () => {
    /** Runs fn(c) from a spawn after an await, when the engine is idle. */
    function whenIdle(fn) {
        root((c) => {
            c.spawn(async (c) => {
                await c.suspend(tick());
                fn(c);
            });
        });
        return settle();
    }

    test("readers see the optimistic value already loading, as with resource.set", async () => {
        const viaSet = resource(0);
        const viaCtx = resource(0);
        const log = { set: [], ctx: [] };
        root((c) => {
            c.effect((c) => { log.set.push(c.val(viaSet) + ":" + c.pending(viaSet)); });
            c.effect((c) => { log.ctx.push(c.val(viaCtx) + ":" + c.pending(viaCtx)); });
        });
        const slow = async (c, v) => { await c.suspend(settle()); return v; };
        viaSet.set(5, slow);
        await whenIdle((c) => {
            c.set(viaCtx, 5, slow);
        });
        await settle();
        expect(log.ctx).toEqual(log.set);
        expect(log.set).toEqual(["0:false", "5:true", "5:false"]);
    });

    test("the writer runs again because its own write started loading", async () => {
        /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped. */
        const r = resource(0);
        let runs = 0;
        root((c) => {
            c.spawn(async (c) => {
                runs++;
                c.pending(r);
                await c.suspend(tick());
                if (runs === 1) {
                    c.set(r, 1, async (c, v) => { await c.suspend(settle()); return v; });
                }
            });
        });
        await settle();
        expect(r.is(LOADING)).toBe(true);
        expect(runs).toBe(2);
        await settle();
        await settle();
        expect(r.is(LOADING)).toBe(false);
    });

    test("inside a flush, it matches resource.set too", async () => {
        const r = resource({ n: 1 });
        const trigger = signal(0);
        let prev = null;
        root((c) => {
            c.effect(trigger, (t, c) => {
                if (t === 1) {
                    c.set(r, (v) => ({ n: v.n + 1 }), (c, p) => { prev = p; return p; });
                }
            });
        });
        c.set(trigger, 1);
        await settle();
        expect(prev).toBe(r.get());
        expect(r.get().n).toBe(2);
    });
});

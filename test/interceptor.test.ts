import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Channel, EffectReader, Post, SpawnReader } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** Changed 2026-11-23 (snapshot): the "contextual set (interceptor pattern)"
 *  tests were deleted: the contextual-write guard is dropped, and a node that
 *  writes a signal it reads runs again in the next tick. */

describe("a context outside its run", () => {
    test("a write from an event handler is not guarded: the node runs again", () => {
        const count = c.signal(0);
        const seen: number[] = [];
        let onclick!: () => void;
        const r = c.root((c) => {
            c.effect((c) => {
                seen.push(c.get(count));
                onclick = () => c.set(count, (n) => n + 1);
            });
        });
        onclick();
        onclick();
        expect(c.peek(count)).toBe(2);
        expect(seen).toEqual([0, 1, 2]);
        c.dispose(r);
    });

    test("a read through it throws, and leaves the node's deps alone", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const seen: number[] = [];
        let kept!: EffectReader;
        const r = c.root((c) => {
            c.effect((c) => {
                c.get(a);
                // oxlint-disable-next-line anod/no-context-escape -- pins that a read through a kept context throws
                kept = c;
            });
            c.effect((c) => {
                /** A helper that closes over the other context. */
                // oxlint-disable-next-line anod/no-outer-context -- pins that a read through a kept context throws
                expect(() => kept.get(b)).toThrow();
                seen.push(c.get(b));
            });
        });
        c.set(b, 1);
        c.set(b, 2);
        expect(seen).toEqual([0, 1, 2]);
        c.dispose(r);
    });

    test("a read in a cleanup throws: the cleanup runs outside the run", () => {
        const s = c.signal(0);
        const errors = [];
        const r = c.root((c) => {
            c.effect((c) => {
                c.get(s);
                c.cleanup(() => {
                    try {
                        c.get(s);
                    } catch (err) {
                        errors.push(err.message);
                    }
                });
            });
        });
        c.set(s, 1);
        expect(errors.length).toBe(1);
        c.dispose(r);
    });
});

describe("optimistic update interceptor (async)", () => {
    test("server agrees — value persists", async () => {
        await new Promise<void>((done) => {
            c.root((c) => {
                const name = c.signal("alice");
                let serverLog: string[] = [];

                c.spawn((c) => {
                    let val = c.get(name);
                    let snapshot = val;
                    /** Fake server call that echoes the value back. */
                    c.suspend(
                        Promise.resolve({ ok: true, value: val }),
                        (response) => {
                            if (response.value !== snapshot) {
                                c.set(name, response.value);
                            }
                            serverLog.push("saved:" + response.value);
                        },
                        (e) => {
                            c.set(name, snapshot);
                            serverLog.push("rollback:" + snapshot);
                        }
                    );
                });

                /** Let the initial spawn settle. */
                settle().then(() => {
                    expect(c.peek(name)).toBe("alice");
                    expect(serverLog).toEqual(["saved:alice"]);

                    /** User writes optimistically. */
                    c.set(name, "bob");
                    settle().then(() => {
                        expect(c.peek(name)).toBe("bob");
                        expect(serverLog).toEqual(["saved:alice", "saved:bob"]);
                        done();
                    });
                });
            });
        });
    });

    test("server rejects — rollback to snapshot", async () => {
        await new Promise<void>((done) => {
            c.root((c) => {
                const count = c.signal(0);
                let log: string[] = [];

                c.spawn((c) => {
                    let val = c.get(count);
                    let snapshot = val;
                    c.suspend(
                        Promise.reject(new Error("server error")),
                        () => {},
                        (e) => {
                            /** Server rejected — roll back to what we had. */
                            c.set(count, snapshot);
                            log.push("rollback:" + snapshot);
                        }
                    );
                });

                settle().then(() => {
                    /** Initial save rejected, rolled back to 0. */
                    expect(c.peek(count)).toBe(0);
                    expect(log).toEqual(["rollback:0"]);

                    /** User writes optimistically. */
                    c.set(count, 5);
                    settle().then(() => {
                        /** Server rejects again, rolls back to 5 (the
                         *  snapshot at the time of the spawn re-run). */
                        expect(c.peek(count)).toBe(5);
                        expect(log).toEqual(["rollback:0", "rollback:5"]);
                        done();
                    });
                });
            });
        });
    });

    test("server corrects value — c.set overwrites optimistic", async () => {
        await new Promise<void>((done) => {
            c.root((c) => {
                const price = c.signal(100);

                c.spawn((c) => {
                    let val = c.get(price);
                    let snapshot = val;
                    /** Server always clamps to max 50. */
                    let serverVal = Math.min(val, 50);
                    c.suspend(
                        Promise.resolve({ value: serverVal }),
                        (response) => {
                            if (response.value !== snapshot) {
                                c.set(price, response.value);
                            }
                        },
                        (e) => {
                            c.set(price, snapshot);
                        }
                    );
                });

                settle().then(() => {
                    /** Server clamped 100 → 50. */
                    expect(c.peek(price)).toBe(50);

                    /** User writes 200 optimistically. */
                    c.set(price, 200);
                    expect(c.peek(price)).toBe(200);

                    settle().then(() => {
                        /** Server clamped 200 → 50 again. */
                        expect(c.peek(price)).toBe(50);
                        done();
                    });
                });
            });
        });
    });

    test("last-write-wins — rapid writes only save the last", async () => {
        await new Promise<void>((done) => {
            c.root((c) => {
                const value = c.signal("a");
                let saves: unknown[] = [];

                c.spawn((c) => {
                    let val = c.get(value);
                    let snapshot = val;
                    /** Simulate server latency. */
                    c.suspend(
                        new Promise<{ value: string }>((r) => setTimeout(() => r({ value: val }), 10)),
                        (response) => {
                            saves.push(response.value);
                            if (response.value !== snapshot) {
                                c.set(value, response.value);
                            }
                        },
                        (e) => {
                            c.set(value, snapshot);
                        }
                    );
                });

                /** Rapid-fire writes — each one restarts the spawn,
                 *  dropping the in-flight request via suspend. */
                c.set(value, "b");
                c.set(value, "c");
                c.set(value, "d");

                /** Only "d" should actually reach the server. */
                setTimeout(() => {
                    expect(saves).toEqual(["d"]);
                    expect(c.peek(value)).toBe("d");
                    done();
                }, 50);
            });
        });
    });

    test("c.set rollback does not re-trigger the spawn", async () => {
        await new Promise<void>((done) => {
            c.root((c) => {
                const s = c.signal("init");
                let spawnRuns = 0;

                c.spawn((c) => {
                    spawnRuns++;
                    let val = c.get(s);
                    let snapshot = val;
                    c.suspend(
                        Promise.reject(new Error("fail")),
                        () => {},
                        (e) => {
                            /** Rollback via c.set — should NOT re-trigger
                             *  this spawn because of the interceptor pattern. */
                            c.set(s, snapshot);
                        }
                    );
                });

                settle().then(() => {
                    expect(spawnRuns).toBe(1);
                    expect(c.peek(s)).toBe("init");

                    /** External write does trigger re-run. */
                    c.set(s, "changed");
                    settle().then(() => {
                        expect(spawnRuns).toBe(2);
                        expect(c.peek(s)).toBe("changed");
                        done();
                    });
                });
            });
        });
    });
});


describe("a post made from a node's context", () => {
    /** Runs fn(c) from a spawn's step, when the engine is idle. */
    function whenIdle(fn: (c: SpawnReader) => void) {
        c.root((c) => {
            c.spawn((c) => {
                c.suspend(tick(), () => {
                    fn(c);
                });
            });
        });
        return settle();
    }

    test("readers see the write already loading, as with a post made from outside", async () => {
        const viaTop = c.channel(0);
        const viaCtx = c.channel(0);
        const log = { top: [] as string[], ctx: [] as string[] };
        c.root((c) => {
            c.effect((c) => { log.top.push(c.get(viaTop) + ":" + c.loading(viaTop)); });
            c.effect((c) => { log.ctx.push(c.get(viaCtx) + ":" + c.loading(viaCtx)); });
        });
        const slow = (c: Post, t: Channel<number>) => { c.set(t, 5); return settle(); };
        c.post(viaTop, slow, viaTop);
        await whenIdle((c) => {
            c.post(viaCtx, slow, viaCtx);
        });
        await settle();
        expect(log.ctx).toEqual(log.top);
        expect(log.top).toEqual(["0:false", "5:true", "5:false"]);
    });

    test("the writer runs again because its own post started loading", async () => {
        /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped. */
        const r = c.channel(0);
        let runs = 0;
        c.root((c) => {
            c.spawn((c) => {
                runs++;
                c.loading(r);
                c.suspend(tick(), () => {
                    if (runs === 1) {
                        c.post(r, (c) => { c.set(r, 1); return settle(); });
                    }
                });
            });
        });
        await settle();
        expect(r.is(Status.Loading)).toBe(true);
        expect(runs).toBe(2);
        await settle();
        await settle();
        expect(r.is(Status.Loading)).toBe(false);
    });

    test("inside a flush, a post's updater sees the value the channel shows", async () => {
        const r = c.channel({ n: 1 });
        const trigger = c.signal(0);
        c.root((c) => {
            c.effect(trigger, (t, c) => {
                if (t === 1) {
                    c.post(r, (c) => { c.set(r, (v) => ({ n: v.n + 1 })); });
                }
            });
        });
        c.set(trigger, 1);
        await settle();
        expect(c.peek(r).n).toBe(2);
        expect(r.is(Status.Loading)).toBe(false);
    });
});

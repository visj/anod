import { describe, test, expect, describeSrc, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Step, Task } from "#anod";

/* A plain c.set() on a task: the value from now on. It takes the place */
/* of a load in flight, as a write to a stale compute takes the place   */
/* of its run: the load started before the write.                       */
/* -------------------------------------------------------------------- */

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * A socket whose reads are thenables that call back synchronously, as a
 * hand-rolled event thenable does: close() answers the pending read.
 */
function syncSocket() {
    let pending = null as ((value: string) => void) | null;
    return {
        next(): PromiseLike<string> {
            /** Not A+: it keeps the callback and returns nothing. */
            return {
                then(res: (value: string) => void) {
                    pending = res;
                }
            } as unknown as PromiseLike<string>;
        },
        close() {
            const res = pending;
            pending = null;
            if (res !== null) {
                res("closed");
            }
        }
    };
}


describe("a plain write to a loading task", () => {
    test("in a batch: loading ends at the write, and the load's answer is dropped", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, "a");
        c.batch(() => {
            c.set(t, "plain");
        });
        expect([c.peek(t), t.is(Status.Loading)]).toEqual(["plain", false]);
        d.resolve("server");
        await tick();
        expect(c.peek(t)).toBe("plain");
    });

    test("of the value it already holds still ends loading, and tells its readers", () => {
        const d = deferred();
        const t = c.task(() => d.promise, "a");
        const seen: unknown[][] = [];
        c.effect((c) => { seen.push([c.get(t), c.loading(t)]); });
        c.batch(() => {
            c.set(t, "a");
        });
        expect(t.is(Status.Loading)).toBe(false);
        expect(seen).toEqual([["a", true], ["a", false]]);
    });

    test("a task waiting on it resumes with the write", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, "a");
        const waiter = c.task((c) => c.suspend(t, (v) => v));
        c.batch(() => {
            c.set(t, "plain");
        });
        await tick();
        expect(c.peek(waiter)).toBe("plain");
        d.resolve("server");
        await tick();
        expect([c.peek(t), c.peek(waiter)]).toEqual(["plain", "plain"]);
    });

    test("a callback waiter resumes with the write, in the same tick", () => {
        const d = deferred();
        const t = c.task(() => d.promise, "a");
        const got: unknown[] = [];
        const r = c.root((c) => {
            c.spawn((c) => {
                c.suspend(t, (v) => { got.push(v); });
            });
        });
        c.set(t, "plain");
        expect(got).toEqual(["plain"]);
        c.dispose(r);
    });

    test("an array wait over it and another task resumes once both have a value", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const a = c.task(() => d1.promise, "a");
        const b = c.task(() => d2.promise, "b");
        let got;
        const r = c.root((c) => {
            c.spawn((c) => {
                c.suspend([a, b], (v) => {
                    got = v;
                });
            });
        });
        c.set(a, "A");
        await tick();
        expect(got).toBe(void 0);
        d2.resolve("B");
        await tick();
        expect(got).toEqual(["A", "B"]);
        c.dispose(r);
    });

    test("from an effect that reads it: loading ends, and the effect runs once more", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, "a");
        const s = c.signal(0);
        let runs = 0;
        c.effect((c) => {
            runs++;
            c.get(t);
            if (c.get(s) > 0) {
                c.set(t, "fx");
            }
        });
        c.set(s, 1);
        expect(runs).toBe(3);
        expect([c.peek(t), t.is(Status.Loading)]).toEqual(["fx", false]);
        d.resolve("server");
        await tick();
        expect(c.peek(t)).toBe("fx");
        expect(runs).toBe(3);
    });

    test("from a step", async () => {
        const d = deferred();
        const go = deferred();
        const t = c.task(() => d.promise, "a");
        const r = c.root((c) => {
            c.spawn((c) => {
                c.suspend(go.promise, () => {
                    c.set(t, "ctx");
                });
            });
        });
        go.resolve();
        await tick();
        expect([c.peek(t), t.is(Status.Loading)]).toEqual(["ctx", false]);
        d.resolve("server");
        await tick();
        expect(c.peek(t)).toBe("ctx");
        c.dispose(r);
    });

    test("an effect that cancels a load by writing a cached value when it sees it loading", async () => {
        const id = c.signal(1);
        const cache: Record<number, string> = { 2: "cached two" };
        let loads = 0;
        const t = c.task<string>((c) => {
            loads++;
            const key = c.get(id);
            c.suspend(tick(), () => "loaded " + key);
        });
        await tick();
        await tick();
        const seen: string[] = [];
        const r = c.root((c) => {
            c.effect((c) => {
                if (c.loading(t) && cache[c.peek(id)] !== void 0) {
                    c.set(t, cache[c.peek(id)]);
                }
                seen.push(c.get(t));
            });
        });
        c.set(id, 2);
        await tick();
        await tick();
        expect(c.peek(t)).toBe("cached two");
        expect(t.is(Status.Loading)).toBe(false);
        expect(seen[seen.length - 1]).toBe("cached two");
        expect(loads).toBe(2);
        c.dispose(r);
    });

    test("a write made in a cleanup, as on unmount, takes the load's place for readers elsewhere", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, "a");
        const seen: unknown[] = [];
        c.effect((c) => { seen.push(c.get(t)); });
        const r = c.root((c) => {
            c.cleanup(() => { c.set(t, "left"); });
        });
        c.dispose(r);
        expect(c.peek(t)).toBe("left");
        d.resolve("server");
        await tick();
        expect(seen).toEqual(["a", "left"]);
    });

    test("its run is revoked, and the next run registers its own revoke hooks", async () => {
        const s = c.signal(1);
        const revoked: number[] = [];
        let runs = 0;
        const t = c.task((c) => {
            c.get(s);
            const run = ++runs;
            c.revoke(() => { revoked.push(run); });
            return new Promise(() => {});
        }, 0);
        c.set(t, 5);
        expect(revoked).toEqual([1]);
        c.set(s, 2);
        c.peek(t);
        expect(runs).toBe(2);
        expect(revoked).toEqual([1]);
    });

    test("its cleanups and deferred fns run at the write", () => {
        const log: string[] = [];
        const t = c.task((c) => {
            c.cleanup(() => { log.push("cleanup"); });
            c.defer(() => { log.push("defer"); });
            return new Promise(() => {});
        }, 0);
        c.set(t, 5);
        expect(log).toEqual(["defer", "cleanup"]);
    });

    test("from its own step: the write takes the place of what the step returns, and readers see it once", async () => {
        const d = deferred();
        const seen: unknown[][] = [];
        let t!: Task<number>;
        c.root((c) => {
            t = c.task((c) => c.suspend(d.promise, () => {
                c.set(t, 9);
                return 5;
            }), 0);
            c.effect((c) => {
                seen.push([c.get(t), c.loading(t)]);
            });
        });
        d.resolve();
        await tick();
        expect(seen).toEqual([[0, true], [9, false]]);
        expect([c.peek(t), t.is(Status.Loading)]).toEqual([9, false]);
    });

    test("runs its cleanups once, and the step of the load it ends never runs", async () => {
        const d = deferred();
        const log: string[] = [];
        const t = c.task((c) => {
            c.cleanup(() => {
                log.push("cleanup");
            });
            return c.suspend(d.promise, (v) => {
                log.push("late " + v);
                return v;
            });
        });
        const w = c.task((c) => c.suspend(t, (v) => "w:" + v));
        c.peek(w);
        c.set(t, "written");
        d.resolve("server");
        await tick();
        expect(log).toEqual(["cleanup"]);
        expect(c.peek(t)).toBe("written");
        expect(c.peek(w)).toBe("w:written");
        c.dispose(w);
        c.dispose(t);
    });

    /** A cleanup that closes the socket answers the pending read at once,
     *  while the write tears the load down: the step belongs to the load
     *  the write ended, and never runs. */
    test("a cleanup that answers the pending read does not run the load's next step", async () => {
        const last = c.signal("none");
        const log: string[] = [];
        let task!: Task<string>;
        const r = c.root((r) => {
            task = r.task((c) => {
                const socket = syncSocket();
                /** Cleanups run last-in first-out. */
                c.cleanup(() => {
                    log.push("cleanup");
                });
                c.cleanup(() => {
                    log.push("close");
                    socket.close();
                });
                const read = (): Step<string> => c.suspend(socket.next(), (v) => {
                    log.push("stale step " + v);
                    c.set(last, v);
                    return read();
                });
                return read();
            });
            r.spawn((c) => {
                c.get(task);
            });
        });
        await tick();
        c.set(task, "written");
        await tick();
        expect(log).toEqual(["close", "cleanup"]);
        expect(c.peek(last)).toBe("none");
        expect(c.peek(task)).toBe("written");
        c.dispose(r);
    });
});

describe("a plain write in the flush of a settle", () => {
    test("an effect that writes back into the task it reads runs once per value", async () => {
        const d = deferred();
        const seen: unknown[] = [];
        let t!: Task<unknown>;
        c.root((c) => {
            t = c.task((c) => c.suspend(d.promise, (x) => x), 0);
            c.effect((c) => {
                const v = c.get(t);
                seen.push([v, t.is(Status.Loading)]);
                if (v === 1) {
                    c.set(t, 2);
                }
            });
        });
        d.resolve(1);
        await tick();
        expect(seen).toEqual([[0, true], [1, false], [2, false]]);
    });
});

describe("a plain write to a task that waits on another task", () => {
    test("through an array wait: the other's later settle does not run or resume it", async () => {
        const d = deferred<number>();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        const t2 = c.task<number>((c) => { runs++; c.suspend([t1], (vs) => vs[0] + 1); });
        const seen: ((number | boolean)[])[] = [];
        c.effect((c) => { seen.push([c.get(t2), c.loading(t2)]); });
        c.set(t2, 50);
        d.resolve(1);
        await tick();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
        expect(seen).toEqual([[void 0, true], [50, false]]);
    });

    test("through a single callback wait: the other's later settle does not run or resume it", async () => {
        const d = deferred<number>();
        const t1 = c.task((c) => c.suspend(d.promise, (v) => v));
        let runs = 0;
        const t2 = c.task<number>((c) => { runs++; c.suspend(t1, (v) => v + 1); });
        c.effect((c) => { c.get(t2); });
        c.set(t2, 50);
        d.resolve(1);
        await tick();
        expect([c.peek(t2), runs, t2.is(Status.Loading)]).toEqual([50, 1, false]);
    });
});

describe("a plain write to a stale task", () => {
    test("with a load in flight: the load is revoked and cleaned up all the same", async () => {
        for (const how of ["fresh", "stale", "batch"]) {
            const s = c.signal(1);
            const log: string[] = [];
            const t = c.task((c) => {
                c.get(s);
                c.revoke(() => log.push("revoke"));
                c.cleanup(() => log.push("cleanup"));
                return new Promise(() => {});
            });
            await tick();
            if (how === "fresh") {
                c.set(t, "written");
            } else if (how === "stale") {
                c.set(s, 2);
                c.set(t, "written");
            } else {
                c.batch(() => {
                    c.set(s, 2);
                    c.set(t, "written");
                });
            }
            expect([how, log]).toEqual([how, ["revoke", "cleanup"]]);
        }
    });

    test("with waiters: they wait for the run that the dep's change asks for, as after any change", async () => {
        for (const opts of [void 0, Mode.Stable]) {
            const s = c.signal(1);
            let loads = 0;
            const answers: ((value: string) => void)[] = [];
            const t = c.task((c) => {
                loads++;
                c.get(s);
                c.suspend(new Promise<string>((resolve) => { answers.push(resolve); }), (v) => v);
            }, "seed", opts);
            const got = ["never", "never", "never"];
            const r = c.root((c) => {
                c.spawn((c) => { c.suspend([t], (v) => { got[0] = v[0]; }); });
                c.spawn((c) => { c.suspend([t], (v) => { got[1] = v[0]; }); });
                c.spawn((c) => { c.suspend(t, (v) => { got[2] = v; }); });
            });
            c.batch(() => {
                c.set(s, 2);
                c.set(t, "written");
            });
            await tick();
            expect([c.peek(t), t.is(Status.Loading), loads]).toEqual(["written", true, 2]);
            for (const answer of answers) {
                answer("loaded");
            }
            await tick();
            expect(got).toEqual(["loaded", "loaded", "loaded"]);
            expect(c.peek(t)).toBe("loaded");
            c.dispose(r);
        }
    });

    test("that has never run, bound or not: the write seeds it, and its first run gets it as prev", async () => {
        for (const kind of ["unbound", "bound"]) {
            const dep = c.signal(1);
            let runs = 0, prevSeen = "none";
            const t = kind === "unbound"
                ? c.task((cx, prev) => { runs++; prevSeen = prev; return Promise.resolve("L" + cx.get(dep)); }, "seed", Mode.Lazy)
                : c.task(dep, (v, cx, prev) => { runs++; prevSeen = prev; return Promise.resolve("L" + v); }, "seed", Mode.Lazy);
            c.set(t, "written");
            expect(runs).toBe(0);
            const first = c.peek(t);
            await tick();
            expect([kind, first, c.peek(t), runs, prevSeen]).toEqual([kind, "written", "L1", 1, "written"]);
        }
    });

    test("what its dropped soft-shielded load read still runs it again", async () => {
        const id = c.signal(1);
        let loads = 0;
        const answers: ((value: void | PromiseLike<void>) => void)[] = [];
        const t = c.task((cx) => {
            loads++;
            const n = cx.get(id);
            cx.shield();
            cx.suspend(new Promise<void>((resolve) => { answers.push(resolve); }), () => "L" + n);
        }, "seed");
        c.set(t, "written");
        c.set(id, 2);
        c.peek(t);
        answers[answers.length - 1]();
        await tick();
        expect([c.peek(t), loads]).toEqual(["L2", 2]);
    });
});

describe("a plain write and a soft shield", () => {
    test("a dep that changed during a soft-shielded load leaves the task stale: it loads again", async () => {
        const id = c.signal(1);
        let loads = 0;
        const answers: ((value: void | PromiseLike<void>) => void)[] = [];
        const t = c.task((cx) => {
            loads++;
            const n = cx.get(id);
            cx.shield();
            cx.suspend(new Promise<void>((resolve) => { answers.push(resolve); }), () => "L" + n);
        }, "seed");
        c.set(id, 2);
        c.set(t, "written");
        expect(c.peek(t)).toBe("written");
        expect(loads).toBe(2);
        answers[1]();
        await tick();
        expect(c.peek(t)).toBe("L2");
    });
});

describe("a plain write to a task that waits on a callback", () => {
    test("is not overwritten by a late resolve", () => {
        let res!: (value?: unknown) => void;
        const t = c.task((c) => {
            c.suspend((resolve) => { res = resolve; });
        }, 0);
        expect(t.is(Status.Loading)).toBe(true);
        c.set(t, 100);
        res(2);
        expect([c.peek(t), t.is(Status.Loading)]).toEqual([100, false]);
    });
});

describe("plain writes to a settled task in one batch", () => {
    test("a write that changes its value and one that puts it back both reach its readers", async () => {
        const t = c.task(async () => 0);
        await tick();
        let runs = 0;
        const r = c.root((r) => {
            r.effect((c) => {
                c.get(t);
                runs++;
            });
        });
        c.batch(() => {
            c.set(t, 1);
            c.set(t, 0);
        });
        expect(c.peek(t)).toBe(0);
        expect(runs).toBe(2);
        c.dispose(r);
    });
});

describe("a plain write to a failed task", () => {
    test("replaces the error: readers get the value, not a throw", async () => {
        const t = c.task(() => Promise.reject(new Error("net")), 1);
        await tick();
        expect(t.is(Status.Error)).toBe(true);
        c.set(t, 5);
        const seen: unknown[] = [];
        c.effect((c) => {
            try {
                seen.push(["value", c.get(t)]);
            } catch (err) {
                seen.push(["threw", err]);
            }
        });
        expect(seen).toEqual([["value", 5]]);
        expect(t.is(Status.Error)).toBe(false);
    });

    test("in a batch too", async () => {
        const t = c.task(() => Promise.reject(new Error("net")), 1);
        await tick();
        c.batch(() => {
            c.set(t, 7);
        });
        expect([c.peek(t), t.is(Status.Error)]).toEqual([7, false]);
    });

    test("a reader of c.error(t) alone runs when the write replaces the error", async () => {
        const t = c.task(() => Promise.reject(new Error("net")), 1);
        await tick();
        const seen: boolean[] = [];
        c.effect((c) => { seen.push(c.error(t) !== null); });
        c.set(t, 5);
        expect(seen).toEqual([true, false]);
    });

    test("an updater on a task that failed while loading again gets its last good value", async () => {
        const fail = c.signal(false);
        const t = c.task((c) => {
            if (c.get(fail)) {
                return Promise.reject(new Error("net"));
            }
            return Promise.resolve(10);
        });
        await tick();
        c.set(fail, true);
        c.peek(t);
        await tick();
        expect(t.is(Status.Error)).toBe(true);
        c.set(t, (v) => v + 1);
        expect([c.peek(t), t.is(Status.Error)]).toEqual([11, false]);
    });
});

describe("a task that fails twice in a row", () => {
    test("keeps the value from before the first failure: for prev, and for an updater", async () => {
        let res!: (value: unknown) => void, rej!: (error: unknown) => void;
        const prevs: string[] = [];
        const t = c.task((c, prev) => {
            prevs.push(prev);
            c.suspend((resolve, reject) => { res = resolve; rej = reject; });
        }, "seed");
        res("good");
        c.refresh(t);
        c.peek(t);
        rej(new Error("one"));
        c.refresh(t);
        c.peek(t);
        rej(new Error("two"));
        expect(t.is(Status.Error)).toBe(true);
        let got;
        c.set(t, (v: unknown) => { got = v; return "written"; });
        expect(got).toBe("good");
        expect(c.peek(t)).toBe("written");
        expect(prevs).toEqual(["seed", "good", "good"]);
    });
});

describe("readers that throw on a write to a task", () => {
    test("the write lands, and throws their error", () => {
        const d = deferred();
        const t = c.task(() => d.promise, 0);
        const r = c.root((c) => {
            c.effect((c) => {
                if (c.get(t) === 5) {
                    throw new Error("reader");
                }
            });
        });
        let caught;
        try {
            c.set(t, 5);
        } catch (err) {
            caught = err;
        }
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("reader");
        expect(c.peek(t)).toBe(5);
        c.dispose(r);
    });
});

describeSrc("engine state after a write to a loading task", () => {
    test("waiters are unlisted when the write resumes them", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, 0);
        const r = c.root((c) => {
            c.spawn((c) => { c.suspend(t, () => {}, () => {}); });
            c.spawn((c) => { c.suspend(t, () => {}); });
        });
        await tick();
        expect((t._fib!._wait1 !== null ? 1 : 0) + (t._fib!._waiters === null ? 0 : t._fib!._waiters.length)).toBe(2);
        c.set(t, 1);
        expect(t._fib!._wait1).toBe(null);
        c.dispose(r);
    });

    test("the write gives the task a new activation: the load's is stale", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, 0);
        const before = t._time;
        c.set(t, 1);
        expect(t._time).toBeGreaterThan(before);
    });

    /** A task owns no children: _owned stays the prototype's, and the
     *  node keeps its shape. */
    test("the hooks of the load it takes the place of go, and the task gets no _owned of its own", () => {
        const t = c.task((c) => {
            c.cleanup(() => { });
            return c.suspend(new Promise<number>(() => { }), (v) => v);
        }, 0);
        expect(Object.prototype.hasOwnProperty.call(t, "_owned")).toBe(false);
        c.set(t, 1);
        expect(Object.prototype.hasOwnProperty.call(t, "_owned")).toBe(false);
        expect(t._hooks).toBe(null);
    });
});

describe("c.version() in the hooks of a load a write took the place of", () => {
    test("a cleanup and a deferred fn get their own run's number, not the write's", () => {
        let t!: Task<number>;
        let run = -2;
        const seen: number[] = [];
        const r = c.root((r) => {
            t = r.task((c) => {
                run = c.version();
                c.cleanup(() => seen.push(c.version()));
                c.defer(() => seen.push(c.version()));
                return c.suspend({ then() { } } as unknown as PromiseLike<number>, (v) => v);
            }, 0);
        });
        c.set(t, 42);
        expect(seen).toEqual([run, run]);
        expect(c.peek(t)).toBe(42);
        c.dispose(r);
    });
});

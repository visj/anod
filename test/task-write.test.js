import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";

/* A plain c.set() on a task: the value from now on. It takes the place */
/* of a load in flight, as a write to a stale compute takes the place   */
/* of its run: the load started before the write.                       */
/* -------------------------------------------------------------------- */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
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
        const seen = [];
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
        const waiter = c.task(async (c) => await c.suspend(t));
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
        const got = [];
        const r = root((c) => {
            c.spawn((c) => {
                c.suspend(t, (v) => { got.push(v); });
            });
        });
        c.set(t, "plain");
        expect(got).toEqual(["plain"]);
        c.dispose(r);
    });

    test("an array await over it and another task resumes once both have a value", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const a = c.task(() => d1.promise, "a");
        const b = c.task(() => d2.promise, "b");
        let got;
        const r = root((c) => {
            c.spawn(async (c) => {
                got = await c.suspend([a, b]);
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
        const s = signal(0);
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

    test("from a continuation after an await", async () => {
        const d = deferred();
        const go = deferred();
        const t = c.task(() => d.promise, "a");
        const r = root((c) => {
            c.spawn(async (c) => {
                await c.suspend(go.promise);
                c.set(t, "ctx");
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
        const id = signal(1);
        const cache = { 2: "cached two" };
        let loads = 0;
        const t = c.task(async (c) => {
            loads++;
            const key = c.get(id);
            await c.suspend(tick());
            return "loaded " + key;
        });
        await tick();
        await tick();
        const seen = [];
        const r = root((c) => {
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
        const seen = [];
        c.effect((c) => { seen.push(c.get(t)); });
        const r = root((c) => {
            c.cleanup(() => { c.set(t, "left"); });
        });
        c.dispose(r);
        expect(c.peek(t)).toBe("left");
        d.resolve("server");
        await tick();
        expect(seen).toEqual(["a", "left"]);
    });

    test("its controller is aborted, and a new one is given to the next run", async () => {
        const s = signal(1);
        const signals = [];
        const t = c.task((c) => {
            c.get(s);
            signals.push(c.controller().signal);
            return new Promise(() => {});
        }, 0);
        c.set(t, 5);
        expect(signals[0].aborted).toBe(true);
        c.set(s, 2);
        c.peek(t);
        expect(signals.length).toBe(2);
        expect(signals[1].aborted).toBe(false);
    });

    test("its cleanups and finalizers run at the write", () => {
        const log = [];
        const t = c.task((c) => {
            c.cleanup(() => { log.push("cleanup"); });
            c.finalize(() => { log.push("finalize"); });
            return new Promise(() => {});
        }, 0);
        c.set(t, 5);
        expect(log).toEqual(["finalize", "cleanup"]);
    });
});

describe("a plain write to a task with a stream", () => {
    test("after the first yield: the next yield is dropped, and the stream is closed at once", async () => {
        const step = deferred();
        let closed = false;
        const t = c.task(async function* () {
            try {
                yield 1;
                await step.promise;
                yield 2;
            } finally {
                closed = true;
            }
        }, 0);
        await tick();
        expect(c.peek(t)).toBe(1);
        c.set(t, 100);
        expect(c.peek(t)).toBe(100);
        step.resolve();
        await tick();
        expect(c.peek(t)).toBe(100);
        expect(closed).toBe(true);
    });

    test("a refresh after the write opens the stream again", async () => {
        let opened = 0;
        const t = c.task(async function* () {
            opened++;
            yield "feed " + opened;
            await new Promise(() => {});
        }, "");
        await tick();
        c.set(t, "pushed");
        expect(c.peek(t)).toBe("pushed");
        c.refresh(t);
        c.peek(t);
        await tick();
        expect([c.peek(t), opened]).toEqual(["feed 2", 2]);
    });
});

describe("a plain write to a stale task", () => {
    test("with an open stream: the stream is closed and aborted all the same", async () => {
        for (const how of ["fresh", "stale", "batch"]) {
            const s = signal(1);
            const log = [];
            const t = c.task(async function* (c) {
                c.get(s);
                c.controller().signal.addEventListener("abort", () => log.push("abort"));
                c.cleanup(() => log.push("cleanup"));
                yield "first";
                await new Promise(() => {});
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
            expect([how, log]).toEqual([how, ["abort", "cleanup"]]);
        }
    });

    test("with waiters: they wait for the run that the dep's change asks for, as after any change", async () => {
        for (const opts of [void 0, Mode.Stable]) {
            const s = signal(1);
            let loads = 0;
            const answers = [];
            const t = c.task((c) => {
                loads++;
                c.get(s);
                return c.suspend(new Promise((resolve) => { answers.push(resolve); }));
            }, "seed", opts);
            const got = ["never", "never", "never"];
            const r = root((c) => {
                c.spawn(async (c) => { got[0] = (await c.suspend([t]))[0]; });
                c.spawn(async (c) => { got[1] = (await c.suspend([t]))[0]; });
                c.spawn(async (c) => { got[2] = await c.suspend(t); });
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
            const dep = signal(1);
            let runs = 0, prevSeen = "none";
            const t = kind === "unbound"
                ? c.task(async (cx, prev) => { runs++; prevSeen = prev; return "L" + cx.get(dep); }, "seed", Mode.Lazy)
                : c.task(dep, async (v, cx, prev) => { runs++; prevSeen = prev; return "L" + v; }, "seed", Mode.Lazy);
            c.set(t, "written");
            expect(runs).toBe(0);
            const first = c.peek(t);
            await tick();
            expect([kind, first, c.peek(t), runs, prevSeen]).toEqual([kind, "written", "L1", 1, "written"]);
        }
    });

    test("what its dropped soft-shielded load read still runs it again", async () => {
        const id = signal(1);
        let loads = 0;
        const answers = [];
        const t = c.task(async (cx) => {
            loads++;
            const n = cx.get(id);
            cx.shield();
            await cx.suspend(new Promise((resolve) => { answers.push(resolve); }));
            return "L" + n;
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
        const id = signal(1);
        let loads = 0;
        const answers = [];
        const t = c.task(async (cx) => {
            loads++;
            const n = cx.get(id);
            cx.shield();
            await cx.suspend(new Promise((resolve) => { answers.push(resolve); }));
            return "L" + n;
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
        let res;
        const t = c.task((c) => {
            c.suspend((resolve) => { res = resolve; });
        }, 0);
        expect(t.is(Status.Loading)).toBe(true);
        c.set(t, 100);
        res(2);
        expect([c.peek(t), t.is(Status.Loading)]).toEqual([100, false]);
    });
});

describe("a plain write to a failed task", () => {
    test("replaces the error: readers get the value, not a throw", async () => {
        const t = c.task(async () => { throw new Error("net"); }, 1);
        await tick();
        expect(t.is(Status.Error)).toBe(true);
        c.set(t, 5);
        const seen = [];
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
        const t = c.task(async () => { throw new Error("net"); }, 1);
        await tick();
        c.batch(() => {
            c.set(t, 7);
        });
        expect([c.peek(t), t.is(Status.Error)]).toEqual([7, false]);
    });

    test("a reader of c.error(t) alone runs when the write replaces the error", async () => {
        const t = c.task(async () => { throw new Error("net"); }, 1);
        await tick();
        const seen = [];
        c.effect((c) => { seen.push(c.error(t) !== null); });
        c.set(t, 5);
        expect(seen).toEqual([true, false]);
    });

    test("an updater on a task that failed while loading again gets its last good value", async () => {
        const fail = signal(false);
        const t = c.task(async (c) => {
            if (c.get(fail)) {
                throw new Error("net");
            }
            return 10;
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
        let res, rej;
        const prevs = [];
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
        c.set(t, (v) => { got = v; return "written"; });
        expect(got).toBe("good");
        expect(c.peek(t)).toBe("written");
        expect(prevs).toEqual(["seed", "good", "good"]);
    });
});

describe("readers that throw on a write to a task", () => {
    test("the write lands, and throws their error", () => {
        const d = deferred();
        const t = c.task(() => d.promise, 0);
        const r = root((c) => {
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
        const r = root((c) => {
            c.spawn(async (c) => { await c.suspend(t); });
            c.spawn((c) => { c.suspend(t, () => {}); });
        });
        await tick();
        expect(t._chan._waiters.length).toBe(4);
        c.set(t, 1);
        expect(t._chan._waiters).toBe(null);
        c.dispose(r);
    });

    test("the write gives the task a new activation: the load's is stale", async () => {
        const d = deferred();
        const t = c.task(() => d.promise, 0);
        const before = t._time;
        c.set(t, 1);
        expect(t._time).toBeGreaterThan(before);
    });
});

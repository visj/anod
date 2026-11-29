import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";

const tick = () => Promise.resolve();
/** Runs n microtasks: enough for a chain of promise reactions to settle. */
const flush = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};

function deferred() {
    let resolve!: (value?: any) => void, reject!: (error?: any) => void;
    const promise = new Promise<any>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("LAZY", () => {
    describe("compute", () => {
        test("does not run fn until val() is read", () => {
            let runs = 0;
            const c1 = c.compute(() => { runs++; return 1; }, void 0, Mode.Lazy);
            expect(runs).toBe(0);
            expect(c.peek(c1)).toBe(1);
            expect(runs).toBe(1);
        });
    });

    describe("stable compute", () => {
        test("defers initial run", () => {
            const s1 = c.signal(1);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(s1) * 2; }, void 0, Mode.Lazy | Mode.Stable);
            expect(runs).toBe(0);
            expect(c.peek(c1)).toBe(2);
            expect(runs).toBe(1);
        });
    });

    describe("task (async stable)", () => {
        test("defers async compute until read", () => {
            const s1 = c.signal(3);
            let runs = 0;
            const c1 = c.compute(c => { runs++; return c.get(s1); }, void 0, Mode.Lazy | Mode.Stable);
            expect(runs).toBe(0);
        });
    });

    describe("unbound effect", () => {
        test("ignores LAZY -- always runs initially", () => {
            let runs = 0;
            c.root(r => {
                // @ts-expect-error: an unbound effect takes no Mode.Lazy or Mode.Eager; this pins that it's ignored
                r.effect(c => { runs++; }, Mode.Lazy);
                expect(runs).toBe(1);
            });
        });
    });

    describe("owned variants via root", () => {
        test("compute(fn, seed, LAZY) defers", () => {
            c.root(r => {
                const s1 = c.signal(10);
                let runs = 0;
                const c1 = r.compute(c => { runs++; return c.get(s1) * 2; }, void 0, Mode.Lazy | Mode.Stable);
                expect(runs).toBe(0);
                expect(c.peek(c1)).toBe(20);
                expect(runs).toBe(1);
            });
        });
    });

    describe("task suspended on before it ran", () => {
        test("a LAZY task suspended on by a spawn runs then, and the spawn's step gets its value", async () => {
            let n = 0;
            const t = c.task(
                (c) => {
                    n++;
                    c.suspend(tick(), () => "lazy");
                },
                void 0,
                Mode.Lazy
            );
            expect(n).toBe(0);
            const got: any[] = [];
            c.spawn((c) => {
                c.suspend(t, (v) => { got.push(v); });
            });
            expect(n).toBe(1);
            await flush();
            expect(got).toEqual(["lazy"]);
        });

        test("a LAZY task suspended on through the callback form runs then, and the callback gets its value", async () => {
            const log: any[] = [];
            const r = c.root((r) => {
                const t = r.task(
                    (cx) => {
                        cx.suspend(tick(), () => "late");
                    },
                    void 0,
                    Mode.Lazy
                );
                r.spawn((cx) => {
                    cx.suspend(t, (v) => log.push(v));
                });
            });
            await flush();
            expect(log).toEqual(["late"]);
            c.dispose(r);
        });

        test("a LAZY task suspended on in an array starts then, and the spawn gets its value", async () => {
            let got;
            const r = c.root((r) => {
                const t = r.task((cx) => { cx.suspend(Promise.resolve(4), (v) => v); }, void 0, Mode.Lazy);
                r.spawn((cx) => {
                    cx.suspend([t, 1], (v) => { got = v; });
                });
            });
            await flush();
            expect(got).toEqual([4, 1]);
            c.dispose(r);
        });

        test("c.loading() on a LAZY task starts it, and is true until it settles", async () => {
            /** README Evaluation helpers: LAZY skips a node's first run; a read runs it (Compute). c.pending subscribes to the sender. */
            const d = deferred();
            let runs = 0;
            const log: any[] = [];
            const r = c.root((r) => {
                const t = r.task((c) => {
                    runs++;
                    c.suspend(d.promise, (v) => v);
                }, 0, Mode.Lazy);
                r.effect((c) => {
                    log.push(c.loading(t) + ":" + c.get(t));
                });
            });
            expect(runs).toBe(1);
            d.resolve(9);
            await flush();
            expect(log).toEqual(["true:0", "false:9"]);
            c.dispose(r);
        });

        test("a LAZY spawn bound to a loading task skips its first run, then runs on each settle: it waits through a reload", async () => {
            /** LAZY skips a node's first run. A spawn bound to a task waits for each of its loads, as c.suspend() does, so a reload runs it once, on the new value. */
            const id = c.signal(1);
            const got: any[] = [];
            const r = c.root((r) => {
                const t = r.task(id, (i, c) => { c.suspend(Promise.resolve("v" + i), (v) => v); });
                r.spawn(t, (v) => {
                    got.push(v);
                }, Mode.Lazy);
            });
            await flush();
            c.set(id, 2);
            await flush();
            expect(got).toEqual(["v1", "v2"]);
            c.dispose(r);
        });
    });
});

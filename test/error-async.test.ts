import { describe, test, expect, isFatal, errorsOf, thrown, deferred } from "#test-runner";
import { c, Status, Defect } from "#anod";
import {  } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { Spawn, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick);
const later = (ms?: number) => new Promise<void>((r) => setTimeout(r, ms || 0));
const never = () => new Promise(() => {});



/**
 * Runs `body` in a process of its own, for the cases that end in an
 * unhandled rejection, which a test runner would fail on. The body
 * logs one JSON line, which is returned parsed.
 */
/** T is the shape of what the body prints. */
function runIsolated<T = unknown>(body: string): T {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script = `import { c, Status, Defect } from ${JSON.stringify(src)};\n` +
        `const isFatal = (e) => e !== null && typeof e === "object" && e.type === Defect.Fatal;\n` +
        `const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));\n` +
        `function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

describe("a spawn that fails in a step", () => {
    test("its own handler takes it: it lives on, and the failed run's cleanup runs at the next run", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("rec:" + err.error));
                cx.cleanup(() => log.push("cleanup" + v));
                cx.suspend(tick(), () => {
                    if (v === 0) {
                        throw "fail0";
                    }
                    log.push("ok" + v);
                });
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["rec:fail0", "cleanup0", "ok1"]);
    });

    test("its own handler throws: the root's handler gets the new error, then the spawn is disposed and cleaned up", async () => {
        const log: string[] = [];
        let sp!: Spawn;
        const r1 = c.root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            sp = r.spawn((cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.recover((e) => {
                    log.push("own:" + e.error);
                    throw "rethrown";
                });
                cx.suspend(tick(), () => {
                    throw "x";
                });
            });
        });
        await settle();
        expect(log).toEqual(["own:x", "root:rethrown", "cleanup"]);
        expect(sp.is(Status.Disposed)).toBe(true);
        expect(r1.is(Status.Disposed)).toBe(false);
    });

    test("no handler takes it: it is one unhandled rejection holding the PANIC", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push([e.type, e.error]));
            c.root((r) => {
                r.spawn((cx) => {
                    cx.suspend(Promise.resolve(), () => {
                        throw "late";
                    });
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual([[Defect.Panic, "late"]]);
    });

    test("a finalizer that writes: it runs before the handler, and the write lands after it", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                log.push("s" + cx.get(s));
            });
            r.spawn((cx) => {
                cx.finalize(() => {
                    cx.set(s, 1);
                    log.push("finalize");
                });
                cx.recover((err) => {
                    log.push("recover:" + err.error + ":" + c.peek(s));
                });
                cx.suspend(tick(), () => {
                    throw "x";
                });
            });
        });
        await settle();
        expect(log).toEqual(["s0", "finalize", "recover:x:0", "s1"]);
    });

    test("an onReject on the rejected suspend: the spawn lives on and no handler is asked", async () => {
        const log: string[] = [];
        let sp!: Spawn;
        c.root((r) => {
            r.recover(() => log.push("root asked"));
            sp = r.spawn((cx) => {
                cx.recover(() => log.push("own asked"));
                cx.suspend(Promise.reject("rej"), () => {
                    log.push("after");
                }, (e) => {
                    log.push("caught:" + (e && e.error !== void 0 ? e.error : e));
                    log.push("after");
                });
            });
        });
        await settle();
        expect(log).toEqual(["caught:rej", "after"]);
        expect(sp.is(Status.Disposed)).toBe(false);
    });

    test("one whose fn returns a rejected promise: the creator gets nothing, the handler sees it once the rejection settles", async () => {
        const log: string[] = [];
        let sp!: Spawn;
        expect(() =>
            c.root((r) => {
                r.recover((err) => log.push("root:" + err.error));
                sp = r.spawn(() => Promise.reject("sync part"));
            })
        ).not.toThrow();
        await settle();
        expect(log).toEqual(["root:sync part"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("a step that throws with a write to the spawn's dep queued right behind it: its own handler is asked, then it re-runs", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        let res!: (value?: unknown) => void, resQ!: (value?: unknown) => void;
        const q = new Promise((r) => (resQ = r));
        /** A job queued right behind the step's: it writes the spawn's dep. */
        q.then(() => c.set(s, 1));
        c.root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("own" + v + " " + err.error));
                if (v === 0) {
                    cx.suspend(new Promise((r) => (res = r)), () => {
                        log.push("continued");
                        throw "continuation failed";
                    });
                    return;
                }
                log.push("rerun " + v);
            });
        });
        res();
        resQ();
        await later(5);
        expect(log).toEqual(["continued", "own0 continuation failed", "rerun 1"]);
    });

    test("a step that throws with its owner's re-run queued right behind it: its own handler is asked, and the owner's new run is not", async () => {
        const route = c.signal(0);
        const log: string[] = [];
        let res!: (value?: unknown) => void, resQ!: (value?: unknown) => void;
        const q = new Promise((r) => (resQ = r));
        /** A job queued right behind the step's: it re-runs the spawn's owner. */
        q.then(() => c.set(route, 1));
        const app = c.root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.effect((cx) => {
                const v = cx.get(route);
                cx.recover((err) => log.push("owner" + v + " " + err.error));
                cx.spawn((cx) => {
                    cx.recover((err) => log.push("own" + v + " " + err.error));
                    cx.cleanup(() => log.push("spawn" + v + " disposed"));
                    if (v === 0) {
                        cx.suspend(new Promise((r) => (res = r)), () => {
                            log.push("continued");
                            throw "continuation failed";
                        });
                    }
                });
            });
        });
        res();
        resQ();
        await later(5);
        expect(log).toEqual(["continued", "own0 continuation failed", "spawn0 disposed"]);
        c.dispose(app);
    });

    /** The step runs before the queued job that re-runs its owner, so
     *  the error belongs to the owner's run 0, whose handler is asked. */
    test("a step with no handler of its own that throws with its owner's re-run queued behind it: the owner's run is asked", async () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => rejected.push(String(r.error)));
            const route = c.signal(0);
            const log = [];
            let release, go;
            const q = new Promise((r) => (go = r));
            q.then(() => c.set(route, 1));
            c.root((r) => {
                r.recover((err) => log.push("root " + err.error));
                r.effect((cx) => {
                    const v = cx.get(route);
                    cx.recover((err) => log.push("owner" + v + " " + err.error));
                    cx.spawn((cx) => {
                        if (v === 0) {
                            cx.suspend(new Promise((r) => (release = r)), () => {
                                throw "continuation failed";
                            });
                        }
                    });
                });
            });
            release();
            go();
            setTimeout(() => console.log(JSON.stringify({ log, rejected })), 20);
        `);
        expect(res).toEqual({ log: ["owner0 continuation failed"], rejected: [] });
    });

    /** The step runs, then the owner's re-run disposes the spawn in its
     *  teardown: the cleanup's error belongs to the owner's run 0. */
    test("a spawn whose step ran, disposed by its owner's re-run: its cleanup's error does not reach the owner's new run's handler", () => {
        const res = runIsolated<{ log: string[]; rejected: unknown[] }>(`
            const route = c.signal(0);
            const log = [];
            const rejected = [];
            process.on("unhandledRejection", (e) => rejected.push(e && e.error));
            let res, go;
            const q = new Promise((r) => (go = r));
            /** A job queued right behind the step's: it re-runs the spawn's owner. */
            q.then(() => c.set(route, 1));
            c.root((r) => {
                r.recover((err) => { log.push("root " + err.error); });
                r.effect((cx) => {
                    const v = cx.get(route);
                    cx.recover((err) => { log.push("owner" + v + " " + err.error); });
                    cx.spawn((cx) => {
                        cx.cleanup(() => {
                            throw "cleanup" + v;
                        });
                        if (v === 0) {
                            cx.suspend(new Promise((r) => (res = r)), () => {
                                log.push("continued");
                            });
                        }
                    });
                });
            });
            res();
            go();
            setTimeout(() => console.log(JSON.stringify({ log, rejected })), 20);
        `);
        expect(res.log).toEqual(["continued", "owner0 cleanup0"]);
        expect(res.rejected).toEqual([]);
    });
});

describe("c.fatal() in a step", () => {
    test("in a spawn: the call throws a stop signal, the tree goes when the step ends, and the FATAL is unhandled", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = isFatal(r) ? errorsOf(r) : "other:" + String(r); });
            let caught = null;
            let after = 0;
            let disposedInStep = null;
            const r = c.root((r) => {
                r.spawn((cx) => {
                    cx.suspend(Promise.resolve(), () => {
                        try {
                            cx.fatal("async");
                        } catch (e) {
                            caught = e;
                        }
                        disposedInStep = r.is(Status.Disposed);
                        after++;
                    });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ caught: caught !== null, fatal: isFatal(caught), after, disposedInStep, disposed: r.is(Status.Disposed), rejected }));
            }, 20);
        `);
        expect(res).toEqual({ caught: true, fatal: false, after: 1, disposedInStep: false, disposed: true, rejected: ["async"] });
    });

    /** A tree a fatal has ended runs nothing more: a sibling waiter of the
     *  same task, resumed in the same settle, is skipped. */
    test("after c.fatal() in one waiter's callback, a sibling waiter of the same tree does not run its callback", () => {
        let resolveT!: (value: number) => void, t!: Task<number>;
        const out = c.signal(0);
        const log: string[] = [];
        const r1 = c.root((c) => {
            t = c.task<number>((c) => {
                c.suspend<number>((res) => {
                    resolveT = res;
                });
            });
            c.effect((c) => {
                log.push("out " + c.get(out));
            });
        });
        c.root((c) => {
            c.spawn((c) => {
                c.suspend(t, () => {
                    c.fatal("stop");
                });
            });
            c.spawn((c) => {
                c.suspend(t, (v) => {
                    log.push("sibling ran");
                    c.set(out, v);
                });
            });
        });
        const err = thrown(() => resolveT(1));
        expect(err.type).toBe(Defect.Fatal);
        expect(log).toEqual(["out 0"]);
        c.dispose(r1);
    });

    /** The sibling's step is checked when its promise resolves, after the
     *  fatal ended the tree, so it never runs and its write never lands. */
    test("after c.fatal() in a step, a sibling's step of the same tree does not run nor write", () => {
        const res = runIsolated<{ log: string[]; rejected: unknown[] }>(`
            const out = c.signal(0);
            const log = [];
            const rejected = [];
            process.on("unhandledRejection", (e) => rejected.push(e && e.type));
            const dA = deferred(), dB = deferred();
            c.root((c) => { c.effect((c) => log.push("out " + c.get(out))); });
            c.root((c) => {
                c.cleanup(() => log.push("root cleanup"));
                c.spawn((c) => {
                    c.suspend(dA.promise, () => {
                        try { c.fatal("stop"); } catch (e) {}
                    });
                });
                c.spawn((c) => {
                    c.suspend(dB.promise, () => {
                        log.push("sibling continued");
                        c.set(out, 1);
                    });
                });
            });
            dA.resolve();
            dB.resolve();
            setTimeout(() => console.log(JSON.stringify({ log, rejected })), 20);
        `);
        expect(res.rejected).toEqual([Defect.Fatal]);
        expect(res.log).toEqual(["out 0", "root cleanup"]);
    });
});

describe("a child created in a step that fails at creation", () => {
    test("the spawn's handler takes it, and the step goes on", async () => {
        const log: string[] = [];
        let sp!: Spawn;
        c.root((r) => {
            r.recover((err) => log.push("root " + err.error));
            sp = r.spawn((cx) => {
                cx.recover((err) => log.push("spawn took " + err.error));
                cx.suspend(tick(), () => {
                    cx.effect(() => {
                        throw "child";
                    });
                    log.push("continued");
                });
            });
        });
        await settle();
        expect(log).toEqual(["spawn took child", "continued"]);
        expect(sp.is(Status.Disposed)).toBe(false);
    });

    test("declined by every owner: the spawn's handler is asked once, and it is an unhandled rejection", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push("unhandled " + e.error));
            c.root((r) => {
                r.spawn((cx) => {
                    cx.recover((err) => { seen.push("spawn " + err.error); throw err; });
                    cx.suspend(Promise.resolve(), () => {
                        cx.effect(() => { throw "child"; });
                    });
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual(["spawn child", "unhandled child"]);
    });

    test("the same once a guard of the spawn has landed", () => {
        const out = runIsolated(`
            const seen = [];
            process.on("unhandledRejection", (e) => seen.push("unhandled " + e.error));
            const s = c.signal(0);
            c.root((r) => {
                r.spawn((cx) => {
                    cx.get(s);
                    cx.recover((err) => { seen.push("spawn " + err.error); throw err; });
                    cx.guard((g) => g.set(s, 1));
                    cx.suspend(new Promise((res) => setTimeout(res, 1)), () => {
                        cx.effect(() => { throw "child"; });
                    });
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 30);
        `);
        expect(out).toEqual(["spawn child", "unhandled child"]);
    });
});

describe("Defect identity through suspends", () => {
    test("a Defect a promise rejects with passes on unchanged", async () => {
        const a = c.compute((cx) => cx.refuse("r"));
        const d = c.peek(a);
        const t = c.task((cx) => {
            return cx.suspend(Promise.reject(d), (v) => v);
        });
        await settle();
        expect(c.peek(t)).toBe(d);
    });

    test("a task waiting on a task that refuses holds the very same REFUSE", async () => {
        const src = c.task((cx) => cx.suspend(Promise.resolve(), () => cx.refuse("late")));
        const t = c.task((cx) => {
            return cx.suspend(src, (v) => v);
        });
        await settle();
        expect(c.peek(src).type).toBe(Defect.Refuse);
        expect(c.peek(t)).toBe(c.peek(src));
    });

    test("two spawns waiting on a task that fails: both see its very Defect; the one that handles it lives, the other goes", async () => {
        const seen: [string, Defect][] = [];
        let s1!: Spawn, s2!: Spawn, t!: Task<never>;
        c.root((r) => {
            r.recover((err) => seen.push(["root", err]));
            t = r.task((cx) => cx.suspend(tick(), () => {
                throw new Error("task");
            }));
            s1 = r.spawn((cx) => {
                cx.recover((err) => seen.push(["own", err]));
                cx.suspend(t, () => {});
            });
            s2 = r.spawn((cx) => {
                cx.suspend(t, () => {});
            });
        });
        await settle();
        expect(seen.length).toBe(2);
        expect(seen[0][1]).toBe(c.peek(t));
        expect(seen[1][1]).toBe(c.peek(t));
        expect(seen[0][1].type).toBe(Defect.Panic);
        expect(s1.is(Status.Disposed)).toBe(false);
        expect(s2.is(Status.Disposed)).toBe(true);
    });

    test("a spawn whose onReject takes a waited task's refusal gets that very REFUSE and carries on", async () => {
        const log: unknown[] = [];
        let t!: Task<Defect<string>>;
        let sp!: Spawn;
        c.root((r) => {
            t = r.task((cx) => cx.suspend(tick(), () => cx.refuse("nope")));
            sp = r.spawn((cx) => {
                cx.suspend(t, () => {
                    log.push("no throw");
                }, (e) => {
                    log.push(e === c.peek(t) ? "same" : "other", e.type, e.error);
                });
            });
        });
        await settle();
        expect(log).toEqual(["same", Defect.Refuse, "nope"]);
        expect(sp.is(Status.Disposed)).toBe(false);
    });

    test("a promise's rejection reaches onReject as a PANIC holding the reason, alone, through an array, or in a step", async () => {
        const got: Defect<unknown>[] = [];
        c.spawn((cx) => {
            cx.suspend(Promise.reject("x"), () => {}, (e) => {
                got.push(e);
            });
        });
        await settle();
        c.spawn((cx) => {
            cx.suspend(1, () => {
                cx.suspend([Promise.reject("y")], () => {}, (e) => {
                    got.push(e);
                });
            });
        });
        await settle();
        c.spawn((cx) => {
            cx.suspend(Promise.reject("z"), () => {}, (e) => {
                got.push(e);
            });
        });
        await settle();
        expect(got.map((e) => [e.type, e.error])).toEqual([[Defect.Panic, "x"], [Defect.Panic, "y"], [Defect.Panic, "z"]]);
    });

    test("a task's suspend on a promise that rejects hands onReject a PANIC holding the reason", async () => {
        let got!: Defect<unknown>;
        c.task((c) => c.suspend(Promise.reject("x"), (v) => v, (e) => {
            got = e;
            return 1;
        }), 0);
        await settle();
        expect([got.type, got.error]).toEqual([Defect.Panic, "x"]);
    });

    /**
     * A disposed task never answers, so its waiters get a PANIC: an
     * expected abort, not a crash (FATAL) nor a task's answer (REFUSE).
     * It is made once, so every waiter, through recover or onReject,
     * gets the very same Defect.
     */
    test("a disposed task rejects every waiter with the same PANIC Defect", async () => {
        const seen: Defect<Error>[] = [];
        let taskRoot;
        let task!: Task<unknown>;
        const r = c.root((r) => {
            taskRoot = r.root((rt) => {
                task = rt.task((cx) => cx.suspend(never(), (v) => v));
            });
            r.spawn((cx) => {
                cx.recover((err) => {
                    seen.push(err as Defect<Error>);
                    return true;
                });
                cx.suspend(task, () => { });
            });
            r.spawn((cx) => cx.suspend(task, () => { }, (err) => {
                seen.push(err as Defect<Error>);
            }));
        });
        c.dispose(taskRoot);
        await later(5);
        expect(seen.length).toBe(2);
        expect(seen[0]).toBe(seen[1]);
        expect(seen[0]).toBeInstanceOf(Defect);
        expect(seen[0].type).toBe(Defect.Panic);
        expect(seen[0].error.message).toBe("Awaited task was disposed");
        c.dispose(r);
    });
});

describe("a task that fails", () => {
    test("reloading, it is pending while c.error() still has the old error, then it has the data", async () => {
        const id = c.signal(1);
        const log: string[] = [];
        const ds = [deferred(), deferred()];
        c.root((r) => {
            const data = r.task((cx) => {
                const i = cx.get(id);
                return cx.suspend(ds[i - 1].promise, (v) => v);
            });
            r.effect((cx) => {
                const p = cx.loading(data);
                const err = cx.error(data);
                log.push((p ? "L" : "-") + (err ? "E:" + err.error : "") + (!p && !err ? "D:" + cx.get(data) : ""));
            });
        });
        ds[0].reject("x");
        await settle();
        c.set(id, 2);
        ds[1].resolve("ok");
        await settle();
        expect(log).toEqual(["L", "-E:x", "LE:x", "-D:ok"]);
    });

    test("a spawn waiting on it while it reloads waits for the reload, not the old error", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        const t = c.task((cx) => {
            const v = cx.get(s);
            return cx.suspend(tick(), () => {
                if (v === 0) {
                    throw "first";
                }
                return v;
            });
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        c.set(s, 1);
        c.root((r) => {
            r.spawn((cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                cx.suspend(t, (v) => {
                    log.push("got:" + v);
                });
            });
        });
        await settle();
        await settle();
        expect(log).toEqual(["got:1"]);
    });

    test("a fn that returns a rejected promise: the creator gets nothing, a reader's handler sees it once it settles", async () => {
        const log: string[] = [];
        let t!: Task<never>;
        expect(() => {
            t = c.task(() => Promise.reject("sync part"));
        }).not.toThrow();
        c.root((r) => {
            r.effect((cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                log.push("read:" + cx.get(t));
            });
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        expect(log).toEqual(["read:undefined", "rec:sync part"]);
    });

    test("a non-async fn that throws: the task holds the PANIC at once, like a compute", () => {
        const t = c.task(() => {
            throw "now";
        });
        expect(t.is(Status.Error)).toBe(true);
        expect(t.is(Status.Loading)).toBe(false);
        expect((c.peek(t) as Defect).type).toBe(Defect.Panic);
        expect((c.peek(t) as Defect).error).toBe("now");
    });

    /** The fn refuses, then returns a thenable, so its value settles a
     *  microtask later: until then, every error a reader sees is a Defect,
     *  never the previous value. */
    test("c.refuse() in a fn that returns a promise: a reader in the same flush never sees the previous value as the error", async () => {
        const s = c.signal(5);
        const t = c.task((cx) => {
            const v = cx.get(s);
            if (v < 0) {
                return Promise.resolve(cx.refuse("negative"));
            }
            return Promise.resolve(v * 2);
        });
        await settle();
        const caught: unknown[] = [];
        const rejected: (Defect<unknown> | null)[] = [];
        c.effect((cx) => {
            cx.get(s);
            try {
                cx.get(t);
            } catch (err) {
                caught.push(err);
            }
            rejected.push(cx.error(t));
        });
        c.set(s, -1);
        for (const err of caught) {
            expect(err instanceof Defect).toBe(true);
        }
        for (const err of rejected) {
            expect(err === null || err instanceof Defect).toBe(true);
        }
        if (t.is(Status.Error)) {
            expect(c.peek(t) instanceof Defect).toBe(true);
        }
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        expect((c.peek(t) as Defect).type).toBe(Defect.Refuse);
    });
});

describe("callback suspends that fail", () => {
    test("a reject before the fn returns, in a re-run: the spawn's own handler gets a PANIC", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("rec " + err.type + " " + err.error));
                cx.suspend<void>((res, rej) => {
                    if (v === 1) {
                        rej("sync reject");
                    } else {
                        res();
                    }
                });
                log.push("after " + v);
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["after 0", "after 1", "rec " + Defect.Panic + " sync reject", "after 2"]);
    });

    test("a reject before the fn returns, at creation, with no handler: the creator gets it", () => {
        const err = thrown(() =>
            c.root((r) => {
                r.spawn((cx) => {
                    cx.suspend((resolve, reject) => {
                        reject("early");
                    });
                });
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("early");
    });

    test("a task whose onResolve returns c.refuse(): the task is refused, and recovers on the next value", () => {
        const s = c.signal(1);
        const src = c.compute((cx) => cx.get(s));
        const t = c.task((cx) => cx.suspend(src, (v) => (v < 0 ? cx.refuse("negative") : v)));
        expect(c.peek(t)).toBe(1);
        c.set(s, -1);
        const v = c.peek(t);
        expect(t.is(Status.Error)).toBe(true);
        expect((v as Defect).type).toBe(Defect.Refuse);
        expect((v as Defect).error).toBe("negative");
        c.set(s, 2);
        expect(c.peek(t)).toBe(2);
    });

    test("a task whose onReject returns c.refuse(err): it holds the source's very Defect", () => {
        const s = c.signal(0);
        const src = c.compute((cx) => (cx.get(s) === 1 ? cx.refuse("bad") : "good"));
        const t = c.task((cx) => cx.suspend(src, (v) => v, (e) => cx.refuse(e)));
        expect(c.peek(t)).toBe("good");
        c.set(s, 1);
        expect(c.peek(t)).toBe(c.peek(src));
        expect(t.is(Status.Error)).toBe(true);
    });

    test("an array await stops at the first member that failed: a later member's failure runs nothing", async () => {
        const log: string[] = [];
        let rej1!: (error?: unknown) => void, rej2!: (error?: unknown) => void;
        c.root((r) => {
            const t1 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej1 = no;
                });
            });
            const t2 = r.task((cx) => {
                cx.suspend((ok, no) => {
                    rej2 = no;
                });
            });
            r.spawn((cx) => {
                log.push("run");
                cx.recover((e) => log.push("rec:" + e.error));
                cx.suspend([t1, t2], () => {
                    log.push("resumed");
                });
            });
        });
        rej1("one");
        await settle();
        rej2("two");
        await settle();
        expect(log).toEqual(["run", "rec:one"]);
    });
});

describe("whoever settled it gets what no handler took", () => {
    test("resolve() at idle whose reader fails unhandled: resolve() throws it", () => {
        let res!: (value: number) => void;
        const t = c.task<number>((cx) => {
            cx.suspend<number>((r) => {
                res = r;
            });
        });
        const e = c.effect((cx) => {
            if (cx.get(t) === 1) {
                throw "reader";
            }
        });
        const err = thrown(() => res(1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("reader");
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("a spawn's reject() called at idle from outside, with no handler: reject() throws it", () => {
        let rej!: (error?: unknown) => void;
        const sp = c.spawn((cx) => {
            cx.suspend((ok, no) => {
                rej = no;
            });
        });
        const err = thrown(() => rej("nope"));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("nope");
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("reject() at idle of a spawn whose finalizer throws: the run's error first, the finalizer's behind, nothing left over", () => {
        let rej!: (error?: unknown) => void;
        c.root((r) => {
            r.spawn((cx) => {
                cx.finalize(() => {
                    throw "fin";
                });
                cx.suspend((res, reject) => {
                    rej = reject;
                });
            });
        });
        const err = thrown(() => rej("x"));
        expect(errorsOf(err)).toEqual(["x", "fin"]);
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
            });
        });
        expect(() => c.set(s, 1)).not.toThrow();
    });

    test("a task rejected with two waiters whose onReject throws: both are resumed, reject() throws once", () => {
        let reject!: (error?: unknown) => void;
        const log: string[] = [];
        const t = c.task((cx) => {
            cx.suspend((ok, no) => {
                reject = no;
            });
        });
        const w1 = c.spawn((cx) => {
            cx.suspend(t, () => {}, (e) => {
                log.push("w1:" + e.error);
                throw e;
            });
        });
        const w2 = c.spawn((cx) => {
            cx.suspend(t, () => {}, (e) => {
                log.push("w2:" + e.error);
                throw e;
            });
        });
        const err = thrown(() => reject("bad"));
        expect(log).toEqual(["w1:bad", "w2:bad"]);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("bad");
        expect(w1.is(Status.Disposed)).toBe(true);
        expect(w2.is(Status.Disposed)).toBe(true);
    });

    test("c.set(task, v) at idle resumes a waiter whose onResolve throws: the write throws it", async () => {
        const res = c.task((cx) => cx.suspend(never(), () => 1), 0);
        let waiter!: Spawn;
        c.root((r) => {
            waiter = r.spawn((cx) => {
                cx.suspend(res, (v) => {
                    throw "onResolve " + v;
                });
            });
        });
        await settle();
        const err = thrown(() => c.set(res, 5));
        expect(waiter.is(Status.Disposed)).toBe(true);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("onResolve 5");
    });

    test("a cleanup that calls resolve() during dispose(), whose waiter fails unhandled: dispose() throws it", () => {
        let res!: (value?: unknown) => void;
        const t = c.task((cx) => {
            cx.suspend((ok) => {
                res = ok;
            });
        });
        const w = c.spawn((cx) => {
            cx.suspend(t, () => {
                throw "continuation";
            });
        });
        const r = c.root((r) => {
            r.cleanup(() => res(1));
        });
        const err = thrown(() => c.dispose(r));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("continuation");
        expect(w.is(Status.Disposed)).toBe(true);
    });

    test("a spawn rejected through its callback from another effect's run, with no handler: the writer gets it", () => {
        const s = c.signal(0);
        let rej!: (error?: unknown) => void;
        let sp!: Spawn;
        c.root((r) => {
            sp = r.spawn((cx) => {
                cx.suspend((resolve, reject) => {
                    rej = reject;
                });
            });
        });
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    rej("bad");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(sp.is(Status.Disposed)).toBe(true);
        expect(err).not.toBe(null);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("bad");
    });

    test("a callback waiter on a task a dispose() ends, with no handler: dispose() throws its PANIC", () => {
        let sp!: Spawn;
        let t!: Task<void>;
        const a = c.root((r) => {
            t = r.task((cx) => cx.suspend(never(), () => {}));
        });
        c.root((r2) => {
            sp = r2.spawn((cx) => {
                cx.suspend(t, () => {});
            });
        });
        const err = thrown(() => c.dispose(a));
        expect(sp.is(Status.Disposed)).toBe(true);
        expect(err).not.toBe(null);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("Awaited task was disposed");
    });

    test("a callback waiter on a task a dispose() ends, with a root handler: dispose() throws nothing, and its root's handler gets the PANIC", async () => {
        const seen: string[] = [];
        let sp!: Spawn;
        let t!: Task<void>;
        const a = c.root((r) => {
            t = r.task((cx) => cx.suspend(never(), () => {}));
        });
        c.root((r2) => {
            r2.recover((err) => seen.push((err.error as Error).message));
            sp = r2.spawn((cx) => {
                cx.suspend(t, () => {});
            });
        });
        expect(() => c.dispose(a)).not.toThrow();
        await settle();
        expect(seen).toEqual(["Awaited task was disposed"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("a task's settle resumes every callback waiter, though a waiter task's reader throws in the settle's flush", () => {
        const log: string[] = [];
        let resolveT1!: (value: number) => void;
        let sp!: Spawn;
        c.root((r) => {
            const t1 = r.task((cx) =>
                cx.suspend((res) => {
                    resolveT1 = res;
                })
            );
            const t2 = r.task((cx) => cx.suspend(t1, (v) => v * 2));
            r.effect((cx) => {
                if (!cx.loading(t2) && cx.get(t2) === 2) {
                    throw "boom";
                }
            });
            sp = r.spawn((cx) => {
                cx.suspend(t1, (v) => {
                    log.push("S got " + v);
                });
            });
        });
        const err = thrown(() => resolveT1(1));
        expect(err).not.toBe(null);
        expect(err.error).toBe("boom");
        expect(log).toEqual(["S got 1"]);
        expect(sp.is(Status.Loading)).toBe(false);
    });

    test("two trees ended by the readers of two waiter tasks of one write: the Fatal holds both errors", async () => {
        const res = c.task((cx) => cx.suspend(never(), () => 1), 0);
        const make = (name: string) =>
            c.root((r) => {
                const t = r.task((cx) => cx.suspend(res, (v) => v * 10));
                r.effect((cx) => {
                    if (cx.get(t) === 50) {
                        cx.fatal(name);
                    }
                });
            });
        const a = make("A ends");
        const b = make("B ends");
        await settle();
        const err = thrown(() => c.set(res, 5));
        expect(a.is(Status.Disposed)).toBe(true);
        expect(b.is(Status.Disposed)).toBe(true);
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["A ends", "B ends"]);
    });

    test("a new effect that fails, whose task's waiter elsewhere has a reader that fails: the creator gets its own error first", () => {
        const log: string[] = [];
        const err = thrown(() =>
            c.effect((e) => {
                const T = e.task((cx) => {
                    cx.suspend(() => {});
                });
                /** Elsewhere: a tree of its own, made in the run. */
                e.root((rB) => {
                    const W1 = rB.task((cx) => cx.suspend(T, (v: unknown) => v, () => 1));
                    rB.effect((cx) => {
                        if (cx.get(W1) === 1) {
                            log.push("reader fails");
                            throw "reader";
                        }
                    });
                });
                throw "E fails";
            })
        );
        expect(log).toEqual(["reader fails"]);
        expect(errorsOf(err)).toEqual(["E fails", "reader"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
    });
});

describe("a write made in a step whose readers fail", () => {
    test("the readers' owners see the error, the writing spawn's own handler does not", async () => {
        const s = c.signal(0);
        const seen: unknown[] = [];
        const readerSeen: unknown[] = [];
        c.root((r) => {
            r.recover((err) => readerSeen.push(err.error));
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "reader";
                }
            });
        });
        c.root((r) => {
            r.spawn((cx) => {
                cx.recover((err) => seen.push(err.error));
                cx.suspend(tick(), () => {
                    cx.set(s, 1);
                });
            });
        });
        await settle();
        expect(seen).toEqual([]);
        expect(readerSeen).toEqual(["reader"]);
    });

    test("a reader that is the spawn's own child: each handler is asked once, and declined it is unhandled", () => {
        const res = runIsolated<{ log: string[]; rejected: unknown }>(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = r && r.error !== undefined ? r.error : String(r); });
            const s = c.signal(0);
            const log = [];
            c.root((r) => {
                r.recover((err) => {
                    log.push("root:" + err.error);
                    throw err;
                });
                r.spawn((cx) => {
                    cx.recover((err) => {
                        log.push("spawn:" + err.error);
                        throw err;
                    });
                    cx.effect((cx2) => {
                        if (cx2.get(s) === 1) {
                            throw "child";
                        }
                    });
                    cx.suspend(Promise.resolve(), () => {
                        cx.set(s, 1);
                    });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ log, rejected }));
            }, 20);
        `);
        expect(res.log).toEqual(["spawn:child", "root:child"]);
        expect(res.rejected).toBe("child");
    });

    test("a disposal right behind a step, whose cleanup throws: its error does not leak into a later creation or write", () => {
        const out = runIsolated(`
            process.on("unhandledRejection", () => {});
            let resolveP;
            const p = new Promise((r) => (resolveP = r));
            const log = [];
            let sp;
            c.root((r) => {
                sp = r.spawn((cx) => {
                    cx.cleanup(() => { log.push("cleanup"); throw "cleanup-err"; });
                    cx.suspend(p, () => {
                        log.push("continued");
                    });
                });
            });
            p.then(() => c.dispose(sp));
            resolveP(1);
            setTimeout(() => {
                const s = c.signal(0);
                const caught = [];
                try { c.root((r) => { r.effect((cx) => { cx.get(s); }); }); } catch (e) { caught.push("root"); }
                try { c.set(s, 1); } catch (e) { caught.push("set"); }
                console.log(JSON.stringify({ log, caught }));
            }, 20);
        `);
        expect(out).toEqual({ log: ["continued", "cleanup"], caught: [] });
    });

    /** The step's write lands before its guard, and fails a reader with
     *  no handler, an unhandled rejection: the guard still lands. */
    test("a guard still lands when the writes its step queued before it fail", () => {
        const out = runIsolated<{ a: number; b: number; errors: string[] }>(`
            const errors = [];
            process.on("unhandledRejection", (e) => { errors.push(String(e && e.error ? e.error.message : e)); });
            const a = c.signal(0);
            const b = c.signal(0);
            c.root((r) => { r.effect((c) => { if (c.get(a) === 1) throw new Error("boom"); }); });
            c.root((r) => {
                r.spawn((c) => {
                    c.suspend(Promise.resolve(), () => {
                        c.set(a, 1);
                        c.guard((c) => c.set(b, 1));
                    });
                });
            });
            setTimeout(() => console.log(JSON.stringify({ a: c.peek(a), b: c.peek(b), errors })), 5);
        `);
        expect(out.a).toBe(1);
        expect(out.errors).toEqual(["boom"]);
        expect(out.b).toBe(1);
    });
});

describe("a failed run under a soft shield", () => {
    test("a spawn that survived a failure through its own handler reacts to the dep it read under a soft shield", async () => {
        const tok = c.signal("a");
        const log: string[] = [];
        let fail!: (reason?: unknown) => void;
        c.root((r) => {
            r.spawn((cx) => {
                const t = cx.get(tok);
                cx.shield();
                log.push("run " + t);
                cx.recover((err) => {
                    log.push("handled " + err.error);
                });
                cx.suspend(new Promise((_, j) => (fail = j)), () => {});
            });
        });
        fail("net");
        await settle();
        c.set(tok, "b");
        await settle();
        expect(log).toEqual(["run a", "handled net", "run b"]);
    });

    test("a dep that changed during a failed, handled, soft-shielded run re-runs it once it settles", async () => {
        const token = c.signal("t1");
        const log: string[] = [];
        const d = deferred();
        c.root((r) => {
            r.spawn((cx) => {
                const t = cx.get(token);
                cx.shield();
                cx.recover((err) => log.push("rec " + err.error));
                if (t === "t1") {
                    cx.suspend(d.promise, () => {
                        throw "expired";
                    });
                    return;
                }
                log.push("ok " + t);
            });
        });
        c.set(token, "t2");
        d.resolve();
        await settle();
        expect(log).toEqual(["rec expired", "ok t2"]);
    });

    test("a soft-shielded task whose dep changed during its load still re-runs, though a reader fails unhandled on the value", () => {
        const out = runIsolated<string[]>(`
            const log = [];
            process.on("unhandledRejection", (e) => log.push("unhandled " + e.error));
            const token = c.signal("t1");
            let release;
            const t = c.task((cx) => {
                const tok = cx.get(token);
                cx.shield();
                log.push("run " + tok);
                if (tok === "t1") return cx.suspend(new Promise((r) => (release = r)), () => tok);
                return tok;
            });
            c.root((r) => {
                r.effect((cx) => {
                    if (cx.get(t) === "t1") throw "reader fails";
                });
            });
            c.set(token, "t2");
            release();
            setTimeout(() => { log.push("final " + c.peek(t)); console.log(JSON.stringify(log)); }, 20);
        `);
        /** Whether the re-run comes before or after the rejection is not the point. */
        expect(out.slice().sort()).toEqual(["final t2", "run t1", "run t2", "unhandled reader fails"]);
    });
});

describe("prev after a failed task run", () => {
    test("a task re-run after a failure gets its last good value as prev", async () => {
        const s = c.signal(1);
        const prevs: number[] = [];
        const t = c.task((cx, prev) => {
            prevs.push(prev);
            const v = cx.get(s);
            return cx.suspend(tick(), () => {
                if (v === 2) {
                    throw new Error("x");
                }
                return v * 10;
            });
        }, 0);
        c.peek(t);
        await settle();
        c.set(s, 2);
        c.peek(t);
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        c.set(s, 3);
        c.peek(t);
        await settle();
        expect(c.peek(t)).toBe(30);
        expect(prevs).toEqual([0, 10, 10]);
    });

    test("an accumulating task retried with refresh() after a failed page keeps its list", async () => {
        let page = 0;
        let fail = true;
        const t = c.task((cx, prev) => {
            const n = ++page;
            return cx.suspend(tick(), () => {
                if (n === 2 && fail) {
                    fail = false;
                    page--;
                    throw new Error("page failed");
                }
                return prev.concat(["p" + n]);
            });
        }, [] as string[]);
        c.peek(t);
        await settle();
        c.refresh(t);
        c.peek(t);
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        c.refresh(t);
        c.peek(t);
        await settle();
        expect(c.peek(t)).toEqual(["p1", "p2"]);
    });

    test("a task that failed and loads again keeps throwing that error until it settles", async () => {
        const s = c.signal(1);
        const d = deferred();
        const t = c.task((cx) => {
            const v = cx.get(s);
            if (v === 1) {
                throw new Error("first");
            }
            return cx.suspend(d.promise, (v) => v);
        });
        c.peek(t);
        await settle();
        const first = c.peek(t) as Defect<Error>;
        expect(first.error.message).toBe("first");
        c.set(s, 2);
        expect(c.peek(t)).toBe(first);
        expect(t.is(Status.Loading)).toBe(true);
        d.resolve(5);
        await settle();
        expect(c.peek(t)).toBe(5);
    });
});

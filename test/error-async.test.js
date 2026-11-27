import { describe, test, expect, isFatal, errorsOf } from "#test-runner";
import { signal, root, c, Status, Defect } from "#anod";
import {  } from "#anod-internal";
import { spawnSync } from "node:child_process";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick);
const later = (ms) => new Promise((r) => setTimeout(r, ms || 0));
const never = () => new Promise(() => {});

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** A promise with its resolve and reject. */
function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/**
 * Runs `body` in a process of its own, for the cases that end in an
 * unhandled rejection, which a test runner would fail on. The body
 * logs one JSON line, which is returned parsed.
 */
function runIsolated(body) {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, Status, Defect } from ${JSON.stringify(src)};\n` +
        `const isFatal = (e) => e !== null && typeof e === "object" && e.type === Defect.Fatal;\n` +
        `const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

describe("a spawn that fails after an await", () => {
    test("its own handler takes it: it lives on, and the failed run's cleanup runs at the next run", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.spawn(async (cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("rec:" + err.error));
                cx.cleanup(() => log.push("cleanup" + v));
                await cx.suspend(tick());
                if (v === 0) {
                    throw "fail0";
                }
                log.push("ok" + v);
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["rec:fail0", "cleanup0", "ok1"]);
    });

    test("its own handler throws: the root's handler gets the new error, then the spawn is disposed and cleaned up", async () => {
        const log = [];
        let sp;
        const r1 = root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            sp = r.spawn(async (cx) => {
                cx.cleanup(() => log.push("cleanup"));
                cx.recover((e) => {
                    log.push("own:" + e.error);
                    throw "rethrown";
                });
                await cx.suspend(tick());
                throw "x";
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
            root((r) => {
                r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    throw "late";
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 20);
        `);
        expect(out).toEqual([[Defect.Panic, "late"]]);
    });

    test("a finalizer that writes: it runs before the handler, and the write lands after it", async () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.effect((cx) => {
                log.push("s" + cx.get(s));
            });
            r.spawn(async (cx) => {
                cx.finalize(() => {
                    cx.set(s, 1);
                    log.push("finalize");
                });
                cx.recover((err) => {
                    log.push("recover:" + err.error + ":" + c.peek(s));
                });
                await cx.suspend(tick());
                throw "x";
            });
        });
        await settle();
        expect(log).toEqual(["s0", "finalize", "recover:x:0", "s1"]);
    });

    test("a try/catch around the rejected suspend: the spawn lives on and no handler is asked", async () => {
        const log = [];
        let sp;
        root((r) => {
            r.recover(() => log.push("root asked"));
            sp = r.spawn(async (cx) => {
                cx.recover(() => log.push("own asked"));
                try {
                    await cx.suspend(Promise.reject("rej"));
                } catch (e) {
                    log.push("caught:" + (e && e.error !== void 0 ? e.error : e));
                }
                log.push("after");
            });
        });
        await settle();
        expect(log).toEqual(["caught:rej", "after"]);
        expect(sp.is(Status.Disposed)).toBe(false);
    });

    test("a plain await continuation of a disposed spawn that throws is dropped: no handler, no unhandled rejection", () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => { rejected.push(String(r && r.error !== undefined ? r.error : r)); });
            const log = [];
            const r1 = root((r) => {
                r.recover(() => log.push("asked"));
                r.spawn(async (cx) => {
                    await Promise.resolve();
                    throw "stale";
                });
            });
            c.dispose(r1);
            setTimeout(() => { console.log(JSON.stringify({ log, rejected })); }, 20);
        `);
        expect(res.log).toEqual([]);
        expect(res.rejected).toEqual([]);
    });

    test("one whose sync part throws: the creator gets nothing, the handler sees it once the rejection settles", async () => {
        const log = [];
        let sp;
        const err = thrown(() =>
            root((r) => {
                r.recover((err) => log.push("root:" + err.error));
                sp = r.spawn(async () => {
                    throw "sync part";
                });
            })
        );
        expect(err).toBe(null);
        await settle();
        expect(log).toEqual(["root:sync part"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("a held continuation that throws while a re-run waits for it: its own handler is asked", async () => {
        const s = signal(0);
        const log = [];
        let res, resQ;
        const q = new Promise((r) => (resQ = r));
        /** A job queued after the guard's check, before the continuation: it writes the spawn's dep. */
        q.then(() => c.set(s, 1));
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.spawn(async (cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("own" + v + " " + err.error));
                if (v === 0) {
                    await cx.suspend(new Promise((r) => (res = r)));
                    log.push("continued");
                    throw "continuation failed";
                }
                log.push("rerun " + v);
            });
        });
        res();
        resQ();
        await later(5);
        expect(log).toEqual(["continued", "own0 continuation failed", "rerun 1"]);
    });

    test("a held continuation that throws after its owner re-ran: its own handler is asked, and the owner's new run is not", async () => {
        const route = signal(0);
        const log = [];
        let res, resQ;
        const q = new Promise((r) => (resQ = r));
        /** A job queued after the guard's check, before the continuation: it re-runs the spawn's owner. */
        q.then(() => c.set(route, 1));
        const app = root((r) => {
            r.recover((err) => log.push("root " + err.error));
            r.effect((cx) => {
                const v = cx.get(route);
                cx.recover((err) => log.push("owner" + v + " " + err.error));
                cx.spawn(async (cx) => {
                    cx.recover((err) => log.push("own" + v + " " + err.error));
                    cx.cleanup(() => log.push("spawn" + v + " disposed"));
                    if (v === 0) {
                        await cx.suspend(new Promise((r) => (res = r)));
                        log.push("continued");
                        throw "continuation failed";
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

    /** Changed 2026-11-26: a continuation the guard let through locks its
     *  owners, as a shield does, so the owner re-runs after it: the error
     *  belongs to the owner's run 0, whose handler is asked. */
    test("a held continuation that throws while its owner's re-run waits: the owner's run is asked", async () => {
        const res = runIsolated(`
            const rejected = [];
            process.on("unhandledRejection", (r) => rejected.push(String(r.error)));
            const route = signal(0);
            const log = [];
            let release, go;
            const q = new Promise((r) => (go = r));
            q.then(() => c.set(route, 1));
            root((r) => {
                r.recover((err) => log.push("root " + err.error));
                r.effect((cx) => {
                    const v = cx.get(route);
                    cx.recover((err) => log.push("owner" + v + " " + err.error));
                    cx.spawn(async (cx) => {
                        if (v === 0) {
                            await cx.suspend(new Promise((r) => (release = r)));
                            throw "continuation failed";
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
});

describe("c.fatal() after an await", () => {
    test("in a spawn: the call throws a stop signal, the tree goes when the step ends, and the FATAL is unhandled", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = isFatal(r) ? errorsOf(r) : "other:" + String(r); });
            let caught = null;
            let after = 0;
            let disposedInStep = null;
            const r = root((r) => {
                r.spawn(async (cx) => {
                    await cx.suspend(Promise.resolve());
                    try {
                        cx.fatal("async");
                    } catch (e) {
                        caught = e;
                    }
                    disposedInStep = r.is(Status.Disposed);
                    after++;
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ caught: caught !== null, fatal: isFatal(caught), after, disposedInStep, disposed: r.is(Status.Disposed), rejected }));
            }, 20);
        `);
        expect(res).toEqual({ caught: true, fatal: false, after: 1, disposedInStep: false, disposed: true, rejected: ["async"] });
    });
});

describe("a child created after an await that fails at creation", () => {
    test("the spawn's handler takes it, and the continuation goes on", async () => {
        const log = [];
        let sp;
        root((r) => {
            r.recover((err) => log.push("root " + err.error));
            sp = r.spawn(async (cx) => {
                cx.recover((err) => log.push("spawn took " + err.error));
                await cx.suspend(tick());
                cx.effect(() => {
                    throw "child";
                });
                log.push("continued");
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
            root((r) => {
                r.spawn(async (cx) => {
                    cx.recover((err) => { seen.push("spawn " + err.error); throw err; });
                    await cx.suspend(Promise.resolve());
                    cx.effect(() => { throw "child"; });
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
            const s = signal(0);
            root((r) => {
                r.spawn(async (cx) => {
                    cx.get(s);
                    cx.recover((err) => { seen.push("spawn " + err.error); throw err; });
                    cx.guard((g) => g.set(s, 1));
                    await cx.suspend(new Promise((res) => setTimeout(res, 1)));
                    cx.effect(() => { throw "child"; });
                });
            });
            setTimeout(() => console.log(JSON.stringify(seen)), 30);
        `);
        expect(out).toEqual(["spawn child", "unhandled child"]);
    });
});

describe("Defect identity through awaits", () => {
    test("a Defect a promise rejects with passes on unchanged", async () => {
        const a = c.compute((cx) => cx.refuse("r"));
        const d = c.peek(a);
        const t = c.task(async (cx) => {
            return await cx.suspend(Promise.reject(d));
        });
        await settle();
        expect(c.peek(t)).toBe(d);
    });

    test("a task awaiting a task that refuses holds the very same REFUSE", async () => {
        const src = c.task(async (cx) => {
            await cx.suspend(Promise.resolve());
            return cx.refuse("late");
        });
        const t = c.task(async (cx) => {
            return await cx.suspend(src);
        });
        await settle();
        expect(c.peek(src).type).toBe(Defect.Refuse);
        expect(c.peek(t)).toBe(c.peek(src));
    });

    test("two spawns awaiting a task that fails: both see its very Defect; the one that handles it lives, the other goes", async () => {
        const seen = [];
        let s1, s2, t;
        root((r) => {
            r.recover((err) => seen.push(["root", err]));
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                throw new Error("task");
            });
            s1 = r.spawn(async (cx) => {
                cx.recover((err) => seen.push(["own", err]));
                await cx.suspend(t);
            });
            s2 = r.spawn(async (cx) => {
                await cx.suspend(t);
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

    test("a spawn that catches an awaited task's refusal gets that very REFUSE and carries on", async () => {
        const log = [];
        let t;
        let sp;
        root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(tick());
                return cx.refuse("nope");
            });
            sp = r.spawn(async (cx) => {
                try {
                    await cx.suspend(t);
                } catch (e) {
                    log.push(e === c.peek(t) ? "same" : "other", e.type, e.error);
                    return;
                }
                log.push("no throw");
            });
        });
        await settle();
        expect(log).toEqual(["same", Defect.Refuse, "nope"]);
        expect(sp.is(Status.Disposed)).toBe(false);
    });

    test("a promise's rejection reaches await c.suspend() as a PANIC holding the reason, as through an array or onReject", async () => {
        const got = [];
        c.spawn(async (cx) => {
            try {
                await cx.suspend(Promise.reject("x"));
            } catch (e) {
                got.push(e);
            }
            try {
                await cx.suspend([Promise.reject("y")]);
            } catch (e) {
                got.push(e);
            }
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

    test("a task's await of a promise that rejects throws a PANIC holding the reason", async () => {
        let got;
        c.task(async (c) => {
            try {
                await c.suspend(Promise.reject("x"));
            } catch (e) {
                got = e;
            }
            return 1;
        }, 0);
        await settle();
        expect([got.type, got.error]).toEqual([Defect.Panic, "x"]);
    });
});

describe("a task that fails", () => {
    test("reloading, it is pending while c.error() still has the old error, then it has the data", async () => {
        const id = signal(1);
        const log = [];
        const ds = [deferred(), deferred()];
        root((r) => {
            const data = r.task(async (cx) => {
                const i = cx.get(id);
                return await cx.suspend(ds[i - 1].promise);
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

    test("a spawn awaiting it while it reloads waits for the reload, not the old error", async () => {
        const s = signal(0);
        const log = [];
        const t = c.task(async (cx) => {
            const v = cx.get(s);
            await cx.suspend(tick());
            if (v === 0) {
                throw "first";
            }
            return v;
        });
        await settle();
        expect(t.is(Status.Error)).toBe(true);
        c.set(s, 1);
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((e) => log.push("rec:" + e.error));
                log.push("got:" + (await cx.suspend(t)));
            });
        });
        await settle();
        await settle();
        expect(log).toEqual(["got:1"]);
    });

    test("an async fn that throws before its first await: the creator gets nothing, a reader's handler sees it a microtask later", async () => {
        const log = [];
        let t;
        expect(thrown(() => {
            t = c.task(async () => {
                throw "sync part";
            });
        })).toBe(null);
        root((r) => {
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
        expect(c.peek(t).type).toBe(Defect.Panic);
        expect(c.peek(t).error).toBe("now");
    });
});

describe("callback suspends that fail", () => {
    test("a reject before the fn returns, in a re-run: the spawn's own handler gets a PANIC", () => {
        const s = signal(0);
        const log = [];
        root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.recover((err) => log.push("rec " + err.type + " " + err.error));
                cx.suspend((res, rej) => {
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
            root((r) => {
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
        const s = signal(1);
        const src = c.compute((cx) => cx.get(s));
        const t = c.task((cx) => cx.suspend(src, (v) => (v < 0 ? cx.refuse("negative") : v)));
        expect(c.peek(t)).toBe(1);
        c.set(s, -1);
        const v = c.peek(t);
        expect(t.is(Status.Error)).toBe(true);
        expect(v.type).toBe(Defect.Refuse);
        expect(v.error).toBe("negative");
        c.set(s, 2);
        expect(c.peek(t)).toBe(2);
    });

    test("a task whose onReject returns c.refuse(err): it holds the source's very Defect", () => {
        const s = signal(0);
        const src = c.compute((cx) => (cx.get(s) === 1 ? cx.refuse("bad") : "good"));
        const t = c.task((cx) => cx.suspend(src, (v) => v, (e) => cx.refuse(e)));
        expect(c.peek(t)).toBe("good");
        c.set(s, 1);
        expect(c.peek(t)).toBe(c.peek(src));
        expect(t.is(Status.Error)).toBe(true);
    });

    test("an array await stops at the first member that failed: a later member's failure runs nothing", async () => {
        const log = [];
        let rej1, rej2;
        root((r) => {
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
            r.spawn(async (cx) => {
                log.push("run");
                cx.recover((e) => log.push("rec:" + e.error));
                await cx.suspend([t1, t2]);
                log.push("resumed");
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
        let res;
        const t = c.task((cx) => {
            cx.suspend((r) => {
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
        let rej;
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
        let rej;
        root((r) => {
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
        const s = signal(0);
        root((r) => {
            r.effect((cx) => {
                cx.get(s);
            });
        });
        expect(thrown(() => c.set(s, 1))).toBe(null);
    });

    test("a task rejected with two waiters whose onReject throws: both are resumed, reject() throws once", () => {
        let reject;
        const log = [];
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
        const res = c.task(async (cx) => {
            await cx.suspend(never());
            return 1;
        }, 0);
        let waiter;
        root((r) => {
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
        let res;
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
        const r = root((r) => {
            r.cleanup(() => res(1));
        });
        const err = thrown(() => c.dispose(r));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("continuation");
        expect(w.is(Status.Disposed)).toBe(true);
    });

    test("a spawn rejected through its callback from another effect's run, with no handler: the writer gets it", () => {
        const s = signal(0);
        let rej;
        let sp;
        root((r) => {
            sp = r.spawn((cx) => {
                cx.suspend((resolve, reject) => {
                    rej = reject;
                });
            });
        });
        root((r) => {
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
        let sp;
        let t;
        const a = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(never());
            });
        });
        root((r2) => {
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

    test("an async waiter on a task a dispose() ends: the rejection arrives after dispose() returns, at its root's handler", async () => {
        const seen = [];
        let sp;
        let t;
        const a = root((r) => {
            t = r.task(async (cx) => {
                await cx.suspend(never());
            });
        });
        root((r2) => {
            r2.recover((err) => seen.push(err.error.message));
            sp = r2.spawn(async (cx) => {
                await cx.suspend(t);
            });
        });
        expect(thrown(() => c.dispose(a))).toBe(null);
        expect(seen).toEqual([]);
        await settle();
        expect(seen).toEqual(["Awaited task was disposed"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("a task's settle resumes every callback waiter, though a waiter task's reader throws in the settle's flush", () => {
        const log = [];
        let resolveT1;
        let sp;
        root((r) => {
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
        const res = c.task(async (cx) => {
            await cx.suspend(never());
            return 1;
        }, 0);
        const make = (name) =>
            root((r) => {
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
        const log = [];
        const rB = root(() => {});
        const R = root(() => {});
        const err = thrown(() =>
            R.effect((e) => {
                const T = e.task((cx) => {
                    cx.suspend(() => {});
                });
                const W1 = rB.task((cx) => cx.suspend(T, (v) => v, () => 1));
                rB.effect((cx) => {
                    if (cx.get(W1) === 1) {
                        log.push("reader fails");
                        throw "reader";
                    }
                });
                throw "E fails";
            })
        );
        expect(log).toEqual(["reader fails"]);
        expect(errorsOf(err)).toEqual(["E fails", "reader"]);
        expect(err.inner[0].type).toBe(Defect.Panic);
    });
});

describe("a write made after an await whose readers fail", () => {
    test("the readers' owners see the error, the writing spawn's own handler does not", async () => {
        const s = signal(0);
        const seen = [];
        const readerSeen = [];
        root((r) => {
            r.recover((err) => readerSeen.push(err.error));
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "reader";
                }
            });
        });
        root((r) => {
            r.spawn(async (cx) => {
                cx.recover((err) => seen.push(err.error));
                await cx.suspend(tick());
                cx.set(s, 1);
            });
        });
        await settle();
        expect(seen).toEqual([]);
        expect(readerSeen).toEqual(["reader"]);
    });

    test("a reader that is the spawn's own child: each handler is asked once, and declined it is unhandled", () => {
        const res = runIsolated(`
            let rejected = null;
            process.on("unhandledRejection", (r) => { rejected = r && r.error !== undefined ? r.error : String(r); });
            const s = signal(0);
            const log = [];
            root((r) => {
                r.recover((err) => {
                    log.push("root:" + err.error);
                    throw err;
                });
                r.spawn(async (cx) => {
                    cx.recover((err) => {
                        log.push("spawn:" + err.error);
                        throw err;
                    });
                    cx.effect((cx2) => {
                        if (cx2.get(s) === 1) {
                            throw "child";
                        }
                    });
                    await cx.suspend(Promise.resolve());
                    cx.set(s, 1);
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ log, rejected }));
            }, 20);
        `);
        expect(res.log).toEqual(["spawn:child", "root:child"]);
        expect(res.rejected).toBe("child");
    });

    test("a disposal held by a guarded await whose cleanup throws: its error does not leak into a later creation or write", () => {
        const out = runIsolated(`
            process.on("unhandledRejection", () => {});
            let resolveP;
            const p = new Promise((r) => (resolveP = r));
            const log = [];
            let sp;
            root((r) => {
                sp = r.spawn(async (cx) => {
                    cx.cleanup(() => { log.push("cleanup"); throw "cleanup-err"; });
                    await cx.suspend(p);
                    log.push("continued");
                });
            });
            p.then(() => c.dispose(sp));
            resolveP(1);
            setTimeout(() => {
                const s = signal(0);
                const caught = [];
                try { root((r) => { r.effect((cx) => { cx.get(s); }); }); } catch (e) { caught.push("root"); }
                try { c.set(s, 1); } catch (e) { caught.push("set"); }
                console.log(JSON.stringify({ log, caught }));
            }, 20);
        `);
        expect(out).toEqual({ log: ["continued", "cleanup"], caught: [] });
    });
});

describe("a failed run under a soft shield", () => {
    test("a spawn that survived a failure through its own handler reacts to the dep it read under a soft shield", async () => {
        const tok = signal("a");
        const log = [];
        let fail;
        root((r) => {
            r.spawn(async (cx) => {
                const t = cx.get(tok);
                cx.shield();
                log.push("run " + t);
                cx.recover((err) => {
                    log.push("handled " + err.error);
                });
                await cx.suspend(new Promise((_, j) => (fail = j)));
            });
        });
        fail("net");
        await settle();
        c.set(tok, "b");
        await settle();
        expect(log).toEqual(["run a", "handled net", "run b"]);
    });

    test("a dep that changed during a failed, handled, soft-shielded run re-runs it once it settles", async () => {
        const token = signal("t1");
        const log = [];
        const d = deferred();
        root((r) => {
            r.spawn(async (cx) => {
                const t = cx.get(token);
                cx.shield();
                cx.recover((err) => log.push("rec " + err.error));
                if (t === "t1") {
                    await cx.suspend(d.promise);
                    throw "expired";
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
        const out = runIsolated(`
            const log = [];
            process.on("unhandledRejection", (e) => log.push("unhandled " + e.error));
            const token = signal("t1");
            let release;
            const t = c.task(async (cx) => {
                const tok = cx.get(token);
                cx.shield();
                log.push("run " + tok);
                if (tok === "t1") await cx.suspend(new Promise((r) => (release = r)));
                return tok;
            });
            root((r) => {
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
        const s = signal(1);
        const prevs = [];
        const t = c.task(async (cx, prev) => {
            prevs.push(prev);
            const v = cx.get(s);
            await cx.suspend(tick());
            if (v === 2) {
                throw new Error("x");
            }
            return v * 10;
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
        const t = c.task(async (cx, prev) => {
            const n = ++page;
            await cx.suspend(tick());
            if (n === 2 && fail) {
                fail = false;
                page--;
                throw new Error("page failed");
            }
            return prev.concat(["p" + n]);
        }, []);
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
        const s = signal(1);
        const d = deferred();
        const t = c.task(async (cx) => {
            const v = cx.get(s);
            if (v === 1) {
                throw new Error("first");
            }
            return await cx.suspend(d.promise);
        });
        c.peek(t);
        await settle();
        const first = c.peek(t);
        expect(first.error.message).toBe("first");
        c.set(s, 2);
        expect(c.peek(t)).toBe(first);
        expect(t.is(Status.Loading)).toBe(true);
        d.resolve(5);
        await settle();
        expect(c.peek(t)).toBe(5);
    });
});

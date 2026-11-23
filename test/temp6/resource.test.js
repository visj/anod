import { describe, describeSrc, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, STABLE, EAGER, TRACKING, DISPOSED, PANIC, FATAL } from "#anod";
import { spawnSync } from "node:child_process";

const tick = () => Promise.resolve();
const settle = async () => {
    for (let i = 0; i < 10; i++) {
        await tick();
    }
};
const macrotask = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** An async iterable whose next() answers are handed out by the test. */
function manualStream() {
    const pending = [];
    const s = {
        closed: 0,
        requested: 0,
        push(value) {
            pending.shift().resolve({ value, done: false });
        },
        end(value) {
            pending.shift().resolve({ value, done: true });
        },
        fail(err) {
            pending.shift().reject(err);
        },
        [Symbol.asyncIterator]() {
            return {
                next() {
                    s.requested++;
                    const d = deferred();
                    pending.push(d);
                    return d.promise;
                },
                return() {
                    s.closed++;
                    return Promise.resolve({ value: void 0, done: true });
                }
            };
        }
    };
    return s;
}

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script =
        `import { root, signal, resource, c, batch, LOADING, ERROR, PANIC, FATAL } from ${JSON.stringify(src)};\n` +
        `const rejected = []; process.on("unhandledRejection", (r) => { rejected.push(r !== null && typeof r === "object" && "type" in r ? { defect: true, error: String(r.error), type: r.type, inner: r.inner === null ? null : r.inner.map((x) => String(x.error)) } : { defect: false, error: String(r) }); });\n` +
        body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

describe("creation and options", () => {
    /** README is(): DEFER only applies at creation, so is() doesn't read it back. */
    test("a deferred resource doesn't read back as DEFER, before or after its first refresh", () => {
        const r = resource(1, () => 2, DEFER);
        expect(r.is(DEFER)).toBe(false);
        expect(r.is(LOADING)).toBe(false);
        r.refresh();
        expect(r.get()).toBe(2);
        expect(r.is(DEFER)).toBe(false);
    });

    /** src resource(): "any option but DEFER is ignored". */
    test("options other than DEFER are ignored: not reported, and the loader runs at creation", () => {
        let calls = 0;
        const r = resource(1, () => {
            calls++;
            return 2;
        }, STABLE | EAGER | TRACKING);
        expect(calls).toBe(1);
        expect(r.get()).toBe(2);
        expect(r.is(STABLE)).toBe(false);
        expect(r.is(EAGER)).toBe(false);
        expect(r.is(TRACKING)).toBe(false);
        expect(r.is(DISPOSED)).toBe(false);
    });

    /** src resource(): "Anything but a function as loader is ignored". */
    test("a loader that is not a function is ignored: not loading, refresh() does nothing", () => {
        for (const loader of [5, "x", {}, null, true]) {
            const r = resource(1, loader);
            expect(r.is(LOADING)).toBe(false);
            r.refresh();
            expect(r.is(LOADING)).toBe(false);
            expect(r.get()).toBe(1);
            r.set(2);
            expect(r.get()).toBe(2);
        }
    });

    test("resource() with no arguments holds undefined and is idle", () => {
        const r = resource();
        expect(r.get()).toBe(void 0);
        expect(r.is(LOADING)).toBe(false);
        expect(r.is(ERROR)).toBe(false);
        r.refresh();
        expect(r.is(LOADING)).toBe(false);
    });

    /** README Batching: "Inside a batch, writes are coalesced and the graph flushes once at the end." */
    /** FIXED 2026-11-22, was BUG: creating a resource whose loader runs inside batch() flushes the batch's queued writes early. Root cause: src/internal.js:1626 resource() calls runLoad() directly when !IDLE; runLoad's _settle (2700) or startLoading (1382) calls flush(), and flush() only bails when FLUSHING, which a batch's transact() never sets, so the whole queue drains mid-batch. */
    test("creating a resource inside a batch doesn't flush the batch's queued writes early", () => {
        const s = signal(0);
        const runs = [];
        const seen = [];
        root((c) => {
            c.effect((c) => {
                runs.push(c.val(s));
            });
        });
        batch(() => {
            c.set(s, 1);
            resource(0, () => 5);
            seen.push(s.get());
            c.set(s, 2);
            resource(0, () => new Promise(() => {}));
            seen.push(s.get());
            c.set(s, 3);
        });
        expect(seen).toEqual([0, 0]);
        expect(runs).toEqual([0, 3]);
    });

    /** README: "A loader runs at creation, as a task's fn does." */
    test("a resource created in a batch is loading right after creation", () => {
        let inside;
        let r;
        batch(() => {
            r = resource(0, () => new Promise(() => {}));
            inside = r.is(LOADING);
        });
        expect(inside).toBe(true);
        expect(r.is(LOADING)).toBe(true);
    });

    /** Plain write "writes like a signal": a promise as a value is not awaited. */
    test("a promise as seed or as a plain write is a value, not awaited", async () => {
        const p = Promise.resolve(5);
        const r = resource(p);
        expect(r.get()).toBe(p);
        expect(r.is(LOADING)).toBe(false);
        const q = Promise.resolve(6);
        r.set(q);
        expect(r.get()).toBe(q);
        expect(r.is(LOADING)).toBe(false);
        await settle();
        expect(r.get()).toBe(q);
    });

    /** README: "Signals and resources are not owned, so they are never disposed." */
    test("a resource created in a root keeps loading after the root is disposed; its controller isn't aborted", async () => {
        const d = deferred();
        let ctrl;
        let r;
        const app = root(() => {
            r = resource(0, (c) => {
                ctrl = c.controller();
                return d.promise;
            });
        });
        app.dispose();
        expect(ctrl.signal.aborted).toBe(false);
        expect(r.is(LOADING)).toBe(true);
        d.resolve(7);
        await settle();
        expect(r.get()).toBe(7);
        expect(r.is(LOADING)).toBe(false);
    });
});

describe("loader results of odd shapes", () => {
    test("a loader returning null settles with null, the server's value a failing save falls back to", () => {
        const r = resource(1, () => null);
        expect(r.get()).toBe(null);
        r.set(2, () => {
            throw "no";
        });
        expect(r.get()).toBe(null);
        expect(r.is(ERROR)).toBe(true);
    });

    test("a loader returning an array (a sync iterable) settles with the array itself", () => {
        const arr = [1, 2, 3];
        const r = resource([], () => arr);
        expect(r.get()).toBe(arr);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a loader returning an object whose then is not a function settles with the object", () => {
        const obj = { then: 5 };
        const r = resource(0, () => obj);
        expect(r.get()).toBe(obj);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a loader returning a function settles with the function as the value", () => {
        const fn = () => 1;
        const r = resource(0, () => fn);
        expect(r.get()).toBe(fn);
    });

    /** README: "A load that fails is an error, as a task's is"; the Defect wraps whatever was thrown. */
    test("a loader that throws undefined fails with a PANIC holding undefined", () => {
        const r = resource(1, () => {
            throw void 0;
        });
        expect(r.is(ERROR)).toBe(true);
        let err;
        root((c) => {
            c.effect((c) => {
                err = c.rejected(r);
            });
        });
        expect(err).not.toBe(null);
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe(void 0);
    });

    /** src resolvePromise: "A then() that throws rejects, unless it answered first, as Promise.resolve(thenable) does." */
    test("await c.suspend(value) in a loader passes a plain value through", async () => {
        const r = resource(0, async (c) => {
            const v = await c.suspend(5);
            return v + 1;
        });
        expect(r.is(LOADING)).toBe(true);
        await settle();
        expect(r.get()).toBe(6);
        expect(r.is(LOADING)).toBe(false);
    });

    test("await c.suspend(thenable) whose then() throws rejects into the loader, which fails", async () => {
        const r = resource(0, async (c) => {
            await c.suspend({
                then() {
                    throw "bad then";
                }
            });
            return 1;
        });
        await settle();
        expect(r.is(ERROR)).toBe(true);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a loader that suspends with callbacks twice fails; the first callback's later resolve is ignored", async () => {
        let first;
        const r = resource(0, (c) => {
            c.suspend((res) => {
                first = res;
            });
            c.suspend(() => {});
        });
        expect(r.is(ERROR)).toBe(true);
        expect(r.is(LOADING)).toBe(false);
        first(5);
        await settle();
        expect(r.is(ERROR)).toBe(true);
    });

    test("a save-only returning null confirms null", () => {
        const r = resource(1);
        r.set(() => null);
        expect(r.get()).toBe(null);
        r.set(5, () => {
            throw "x";
        });
        expect(r.get()).toBe(null);
    });
});

describe("streams that break the protocol", () => {
    test("an [Symbol.asyncIterator]() that throws fails the load; a refresh recovers", async () => {
        let n = 0;
        const r = resource(0, () => {
            if (++n === 1) {
                return {
                    [Symbol.asyncIterator]() {
                        throw "no iterator";
                    }
                };
            }
            return 3;
        });
        await settle();
        expect(r.is(ERROR)).toBe(true);
        r.refresh();
        expect(r.is(ERROR)).toBe(false);
        expect(r.get()).toBe(3);
    });

    /** Same protocol rule: for await throws a TypeError on a non-object IteratorResult. */
    /** README: "including the next yield of a generator"; "A load's controller is aborted when a newer load, save or write replaces it." */
    test("a plain write aborts a stream loader's controller at once, before its next yield", async () => {
        let ctrl;
        const s = manualStream();
        const r = resource(0, (c) => {
            ctrl = c.controller();
            return s;
        });
        s.push(1);
        await settle();
        expect(r.get()).toBe(1);
        expect(ctrl.signal.aborted).toBe(false);
        r.set(9);
        expect(ctrl.signal.aborted).toBe(true);
        s.push(2);
        await settle();
        expect(r.get()).toBe(9);
        expect(s.closed).toBe(1);
    });

    test("an effect sees every yield of a stream in order", async () => {
        async function* gen() {
            yield 1;
            yield 2;
            yield 3;
        }
        const r = resource(0, () => gen());
        const seen = [];
        root((c) => {
            c.effect((c) => {
                seen.push(c.val(r));
            });
        });
        await settle();
        expect(seen).toEqual([0, 1, 2, 3]);
        expect(r.is(LOADING)).toBe(false);
    });

    /** README: the server's value is "the last value a load ... confirmed". */
    test("a stream ending with a return value: a failing save falls back to the return value", async () => {
        const s = manualStream();
        const r = resource(0, () => s);
        s.push(1);
        await settle();
        s.end(2);
        await settle();
        expect(r.get()).toBe(2);
        r.set(5, () => {
            throw "no";
        });
        expect(r.get()).toBe(2);
        expect(r.is(ERROR)).toBe(true);
    });

    test("a stream ending without a return value: a failing save falls back to its last yield", async () => {
        const s = manualStream();
        const r = resource(0, () => s);
        s.push(1);
        await settle();
        s.push(4);
        await settle();
        s.end();
        await settle();
        r.set(5, () => {
            throw "no";
        });
        expect(r.get()).toBe(4);
    });

});

describe("errors leaving anod: one Defect", () => {
    /** docs/1.0-api.md §4: "A node's value is one Defect, with inner set to null. So is what c.val() throws, what c.rejected() returns". README: "A Defect a node or a handler sees always has inner set to null." */
    /** docs/1.0-api.md §4: "A Defect thrown back into a node ... becomes a PANIC". */
    test("a loader that throws a caught FATAL Defect fails with a PANIC holding the same error", () => {
        const fatal = thrown(() => {
            root((c) => {
                c.fatal("boom");
            });
        });
        expect(fatal.type).toBe(FATAL);
        const r = resource(0, () => {
            throw fatal;
        });
        let err;
        root((c) => {
            c.effect((c) => {
                err = c.rejected(r);
            });
        });
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("boom");
    });

    test("a save that rejects with a caught FATAL Defect reports a PANIC with the same error", async () => {
        const fatal = thrown(() => {
            root((c) => {
                c.fatal("boom");
            });
        });
        const r = resource(0);
        r.set(1, () => Promise.reject(fatal));
        await settle();
        expect(r.get()).toBe(0);
        let err;
        root((c) => {
            c.effect((c) => {
                err = c.rejected(r);
            });
        });
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("boom");
    });

    /** README "What the caller gets": the write gets one Defect; inner holds the others. */
    test("a plain write at idle whose two readers throw: one Defect, inner holds the second; the write landed", () => {
        const r = resource(0, () => new Promise(() => {}));
        root((c) => {
            c.effect((c) => {
                if (c.val(r) === 1) {
                    throw "a";
                }
            });
            c.effect((c) => {
                if (c.val(r) === 1) {
                    throw "b";
                }
            });
        });
        const err = thrown(() => r.set(1));
        expect(err.error).toBe("a");
        expect(err.inner.map((e) => e.error)).toEqual(["b"]);
        expect(r.get()).toBe(1);
        expect(r.is(LOADING)).toBe(false);
    });

    /** README: "An updater that throws at idle, before anything is written, throws its own value." */
    /** FIXED 2026-11-22, was BUG: r.set(updater, fn) at idle whose updater throws gives the caller a PANIC Defect, not the updater's own value, though nothing was written yet. Root cause: src/internal.js:2818 ResourceProto.set runs saveNow in transact(), whose commitThrow (7518) wraps the updater's throw from writeValue/resolveStart (945) into the flush's Defect. */
    test("r.set(updater, fn) at idle whose updater throws: throws its own value, nothing written, no save", () => {
        const r = resource(0);
        let saved = false;
        const err = thrown(() => r.set(() => {
            throw "upd";
        }, () => {
            saved = true;
        }));
        expect(err).toBe("upd");
        expect(saved).toBe(false);
        expect(r.get()).toBe(0);
        expect(r.is(LOADING)).toBe(false);
    });

    /** README: "a set() updater that throws inside a batch ... reach[es] the caller as a PANIC"; src flush: "A failing updater only loses its own write." */
    test("in a batch, r.set(updater, fn) whose updater throws: a PANIC, the save doesn't run, other writes land", () => {
        const r = resource(0);
        const s = signal(0);
        let saved = false;
        const err = thrown(() => {
            batch(() => {
                r.set(() => {
                    throw "upd";
                }, () => {
                    saved = true;
                });
                c.set(s, 1);
            });
        });
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("upd");
        expect(saved).toBe(false);
        expect(s.get()).toBe(1);
        expect(r.get()).toBe(0);
        expect(r.is(LOADING)).toBe(false);
    });

    /** docs/1.0-api.md §4: errors leaving anod from "a settle at idle" are one Defect. */
    test("an async load settling at idle whose two readers throw: one unhandled Defect with inner", () => {
        const res = runIsolated(`
            let ok;
            const r = resource(0, () => new Promise((res) => { ok = res; }));
            root((c) => {
                c.effect((c) => { if (c.val(r) === 1) throw "a"; });
                c.effect((c) => { if (c.val(r) === 1) throw "b"; });
            });
            ok(1);
            setTimeout(() => {
                console.log(JSON.stringify({ value: r.get(), loading: r.is(LOADING), rejected }));
            }, 20);
        `);
        expect(res.value).toBe(1);
        expect(res.loading).toBe(false);
        expect(res.rejected).toEqual([{ defect: true, error: "a", type: PANIC, inner: ["b"] }]);
    });

    test("an async save failing at idle whose reader throws on the fallback: one unhandled Defect", () => {
        const res = runIsolated(`
            const r = resource(0);
            root((c) => {
                c.effect((c) => { if (c.rejected(r) !== null) throw "saw"; c.val(r); });
            });
            r.set(1, () => Promise.reject("no"));
            setTimeout(() => {
                console.log(JSON.stringify({ value: r.get(), error: r.is(ERROR), rejected }));
            }, 20);
        `);
        expect(res.value).toBe(0);
        expect(res.error).toBe(true);
        expect(res.rejected).toEqual([{ defect: true, error: "saw", type: PANIC, inner: null }]);
    });

    /** README: a failed load or save is held by the resource (is(ERROR), c.rejected()); a superseded one changes nothing. */
    test("failed and superseded loads and saves with no readers leave no unhandled rejection", () => {
        const res = runIsolated(`
            const a = resource(0, () => Promise.reject("load"));
            const b = resource(0);
            b.set(1, () => Promise.reject("save"));
            const d = resource(0, () => Promise.reject("stale"));
            d.set(5);
            const e = resource(0);
            e.set(1, async () => { throw "stale save"; });
            e.set(2);
            const f = resource(0, (c) => { c.suspend((res, rej) => { setTimeout(() => rej("late"), 1); }); });
            f.refresh();
            const g = resource(0, async (c) => { await c.suspend(Promise.reject("guarded")); });
            g.set(3);
            async function* gen() { yield 1; throw "stream"; }
            const h = resource(0, () => gen());
            async function* gen2() { yield 1; await new Promise((ok) => setTimeout(ok, 5)); throw "stale stream"; }
            const k = resource(0, () => gen2());
            setTimeout(() => k.set(8), 1);
            setTimeout(() => {
                console.log(JSON.stringify({ a: a.is(ERROR), b: b.is(ERROR), d: d.get(), e: e.get(), g: g.get(), h: h.is(ERROR), rejected }));
            }, 30);
        `);
        expect(res.rejected).toEqual([]);
        expect(res.a).toBe(true);
        expect(res.b).toBe(true);
        expect(res.d).toBe(5);
        expect(res.e).toBe(2);
        expect(res.g).toBe(3);
        expect(res.h).toBe(true);
    });

    test("a task awaiting a resource whose load fails after the task's root was disposed: nothing reported", () => {
        const res = runIsolated(`
            let fail;
            const r = resource(0, () => new Promise((_, rej) => { fail = rej; }));
            let resumed = false;
            const app = root((c) => {
                c.spawn(async (c) => { await c.suspend(r); resumed = true; });
                c.task(async (c) => { return await c.suspend(r); });
            });
            app.dispose();
            fail("late");
            setTimeout(() => {
                console.log(JSON.stringify({ resumed, error: r.is(ERROR), rejected }));
            }, 20);
        `);
        expect(res.resumed).toBe(false);
        expect(res.error).toBe(true);
        expect(res.rejected).toEqual([]);
    });
});

describe("contextual writes from a context outside its run", () => {
    /** docs/1.0-api.md §2: "c.set() from outside, at idle (an event handler), is a plain write." types: set(sender, value: T | ((prev: T) => T)). */
    /** FIXED 2026-11-21, was BUG: c.set(r, prev => next) from a node's context at idle, outside its activation, runs the updater as a save fn: it gets the Save context as `prev`. Root cause: src/internal.js:2989 contextSet falls back to sender.set(value, asyncFn), and ResourceProto.set (2822) takes a lone function as r.set(fn), a save. */
    test("c.set(r, prev => next) from an event handler is a plain write with an updater", () => {
        const r = resource(1);
        let ctx;
        root((c) => {
            c.effect((c) => {
                ctx = c;
            });
        });
        ctx.set(r, (prev) => (typeof prev === "number" ? prev + 1 : "not a number"));
        expect(r.get()).toBe(2);
        expect(r.is(LOADING)).toBe(false);
    });

    test("c.set(r, v) from an event handler is a plain write: it ends a load in flight", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        let ctx;
        root((c) => {
            c.effect((c) => {
                ctx = c;
            });
        });
        ctx.set(r, 4);
        expect(r.get()).toBe(4);
        expect(r.is(LOADING)).toBe(false);
        d.resolve(9);
        await settle();
        expect(r.get()).toBe(4);
    });

    test("c.set(r, v, fn) from an event handler starts a save", async () => {
        const d = deferred();
        const r = resource(0);
        let ctx;
        root((c) => {
            c.effect((c) => {
                ctx = c;
            });
        });
        ctx.set(r, 4, () => d.promise);
        expect(r.get()).toBe(4);
        expect(r.is(LOADING)).toBe(true);
        d.resolve(5);
        await settle();
        expect(r.get()).toBe(5);
        expect(r.is(LOADING)).toBe(false);
    });

    test("c.set(r, prev => next) from an effect's run is a plain write with an updater", () => {
        const r = resource(1, () => new Promise(() => {}));
        const s = signal(0);
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.set(r, (prev) => prev + 10);
                }
            });
        });
        c.set(s, 1);
        expect(r.get()).toBe(11);
        expect(r.is(LOADING)).toBe(false);
    });
});

describe("the loader's context", () => {
    /** types LoaderContext: "Its controller is aborted when a newer load, save or write supersedes the load." */
    test("a controller the loader aborted itself is replaced, and the replacement is aborted by a refresh", () => {
        let first;
        let second;
        let n = 0;
        const r = resource(0, (c) => {
            if (++n === 1) {
                first = c.controller();
                first.abort();
                second = c.controller();
                return new Promise(() => {});
            }
            return 1;
        });
        expect(second).not.toBe(first);
        expect(second.signal.aborted).toBe(false);
        r.refresh();
        expect(second.signal.aborted).toBe(true);
        expect(r.get()).toBe(1);
    });

    test("c.controller() gives one controller per load, a new one for the next load", () => {
        const ctrls = [];
        const r = resource(0, (c) => {
            ctrls.push(c.controller(), c.controller());
            return new Promise(() => {});
        });
        r.refresh();
        expect(ctrls[0]).toBe(ctrls[1]);
        expect(ctrls[2]).toBe(ctrls[3]);
        expect(ctrls[2]).not.toBe(ctrls[0]);
        expect(ctrls[0].signal.aborted).toBe(true);
        expect(ctrls[2].signal.aborted).toBe(false);
    });

    /** types ResourceContext.version(): "The current activation's sequence number". */
    test("c.version() in a loader is r.version() while the load is current", async () => {
        let inner;
        let after;
        const d = deferred();
        const r = resource(0, async (c) => {
            inner = c.version();
            await c.suspend(d.promise);
            after = c.version();
            return 1;
        });
        expect(inner).toBe(r.version());
        d.resolve();
        await settle();
        expect(after).toBe(inner);
        expect(r.version()).toBe(inner);
    });

    /** types Loader: "Loads a resource: at creation, and on each refresh()." A loader does not track. */
    test("a loader that reads a signal and a compute with get() is not re-run when they change", () => {
        const s = signal(1);
        let calls = 0;
        let doubled;
        root((c) => {
            doubled = c.compute((c) => c.val(s) * 2);
        });
        const r = resource(0, () => {
            calls++;
            return s.get() + doubled.get();
        });
        expect(r.get()).toBe(3);
        c.set(s, 2);
        expect(calls).toBe(1);
        expect(r.get()).toBe(3);
        r.refresh();
        expect(r.get()).toBe(6);
    });

    /** README: "When the task settles, the callback runs synchronously ... a read inside the callback sees the graph as it is after the settle"; a resolve from inside a run is applied after it. */
    test("a reader that resolves the load's callback when it sees it loading: settles in the same flush", () => {
        let resolveIt = null;
        const r = resource(0, (c) => {
            c.suspend((res) => {
                resolveIt = res;
            });
        }, DEFER);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(r);
                const l = c.pending(r);
                seen.push([v, l]);
                if (l && resolveIt !== null) {
                    const f = resolveIt;
                    resolveIt = null;
                    f(7);
                }
            });
        });
        r.refresh();
        expect(seen).toEqual([[0, false], [0, true], [7, false]]);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a reader that resolves a save's callback when it sees it loading: settles in the same flush", () => {
        let saveRes = null;
        const r = resource(0);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(r);
                const l = c.pending(r);
                seen.push([v, l]);
                if (l && saveRes !== null) {
                    const f = saveRes;
                    saveRes = null;
                    f(8);
                }
            });
        });
        r.set(1, (c) => {
            c.suspend((res) => {
                saveRes = res;
            });
        });
        expect(seen).toEqual([[0, false], [1, true], [8, false]]);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a loader iterable returned again on refresh is iterated afresh", async () => {
        let n = 0;
        const iterable = {
            [Symbol.asyncIterator]() {
                const start = ++n * 10;
                let i = 0;
                return {
                    next() {
                        i++;
                        return Promise.resolve(i <= 2 ? { value: start + i, done: false } : { value: void 0, done: true });
                    }
                };
            }
        };
        const r = resource(0, () => iterable);
        await settle();
        expect(r.get()).toBe(12);
        r.refresh();
        await settle();
        expect(r.get()).toBe(22);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a superseded stream without a return() method is dropped without throwing", async () => {
        const pending = [];
        const iterable = {
            [Symbol.asyncIterator]() {
                return {
                    next() {
                        const d = deferred();
                        pending.push(d);
                        return d.promise;
                    }
                };
            }
        };
        const r = resource(0, () => iterable);
        pending.shift().resolve({ value: 1, done: false });
        await settle();
        r.set(5);
        pending.shift().resolve({ value: 2, done: false });
        await settle();
        expect(r.get()).toBe(5);
        expect(pending.length).toBe(0);
    });
});

describe("resources created inside running nodes", () => {
    /** README: a loader that fails is the resource's error, as a task's is; it is not the creator's. */
    test("a resource made in an effect whose loader throws doesn't fail the effect", () => {
        let recovered = 0;
        let err;
        let ran = 0;
        root((c) => {
            c.recover(() => {
                recovered++;
            });
            c.effect((c) => {
                ran++;
                const r = resource(0, () => {
                    throw "load";
                });
                err = c.rejected(r);
            });
        });
        expect(recovered).toBe(0);
        expect(ran).toBe(1);
        expect(err.error).toBe("load");
    });

    test("a resource made in an effect whose sync loader writes itself: the write wins after the run", () => {
        let r;
        root((c) => {
            c.effect(() => {
                r = resource(0, (c) => {
                    c.set(5);
                    return 6;
                });
            });
        });
        expect(r.get()).toBe(5);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a task that makes a resource with a callback loader and awaits it settles with the load", async () => {
        let resolveIt;
        let t;
        root((c) => {
            t = c.task(async (c) => {
                const r = resource(0, (c) => {
                    c.suspend((res) => {
                        resolveIt = res;
                    });
                });
                return (await c.suspend(r)) + 1;
            });
        });
        expect(t.is(LOADING)).toBe(true);
        resolveIt(4);
        await settle();
        expect(t.get()).toBe(5);
    });

    test("a spawn that makes a resource with a sync loader and awaits it gets the loaded value", async () => {
        let got;
        root((c) => {
            c.spawn(async (c) => {
                const r = resource(0, () => 3);
                got = await c.suspend(r);
            });
        });
        await settle();
        expect(got).toBe(3);
    });
});

describe("readers of a resource", () => {
    /** README: a failed load throws on read; a refresh starts from the server's value; c.pending() sees the load. */
    test("an effect reading value, pending and rejected follows load, failure, refresh and success", async () => {
        const loads = [];
        const r = resource(0, () => {
            const d = deferred();
            loads.push(d);
            return d.promise;
        });
        const seen = [];
        root((c) => {
            c.effect((c) => {
                const err = c.rejected(r);
                const l = c.pending(r);
                seen.push([err !== null ? "E" : c.val(r), l]);
            });
        });
        loads[0].reject("down");
        await settle();
        r.refresh();
        loads[1].resolve(5);
        await settle();
        expect(seen).toEqual([[0, true], ["E", false], [0, true], [5, false]]);
    });

    test("an action reading a resource sees the optimistic value loading, then the confirmed one", async () => {
        const d = deferred();
        const r = resource(0);
        const seen = [];
        root((c) => {
            c.on(r, (v) => {
                seen.push([v, r.is(LOADING)]);
            });
        });
        r.set(1, () => d.promise);
        d.resolve(2);
        await settle();
        expect(seen).toEqual([[0, false], [1, true], [2, false]]);
    });

    test("a compute that maps a resource to an unchanged value stops the loading start from reaching its readers", async () => {
        const d = deferred();
        const r = resource(5, () => d.promise, DEFER);
        let runs = 0;
        root((c) => {
            const big = c.compute((c) => c.val(r) > 10);
            c.effect((c) => {
                c.val(big);
                runs++;
            });
        });
        r.refresh();
        expect(runs).toBe(1);
        d.resolve(20);
        await settle();
        expect(runs).toBe(2);
    });

    test("c.pending() with no argument in an effect sees a resource it read loading", () => {
        const r = resource(0, () => new Promise(() => {}), DEFER);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                c.val(r);
                seen.push(c.pending());
            });
        });
        r.refresh();
        expect(seen).toEqual([false, true]);
    });

    /** README "What the caller gets". */
    test("a sync refresh whose reader throws: refresh() throws the Defect, and the load settled", () => {
        let n = 0;
        const r = resource(0, () => ++n);
        root((c) => {
            c.effect((c) => {
                if (c.val(r) === 2) {
                    throw "reader";
                }
            });
        });
        const err = thrown(() => r.refresh());
        expect(err.error).toBe("reader");
        expect(err.inner).toBe(null);
        expect(r.get()).toBe(2);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a sync save whose two readers throw: one Defect; the value is confirmed as the server's", () => {
        const r = resource(0);
        root((c) => {
            c.effect((c) => {
                if (c.val(r) === 3) {
                    throw "a";
                }
            });
            c.effect((c) => {
                if (c.val(r) === 3) {
                    throw "b";
                }
            });
        });
        const err = thrown(() => r.set(1, () => 3));
        expect(err.error).toBe("a");
        expect(err.inner.map((e) => e.error)).toEqual(["b"]);
        expect(r.get()).toBe(3);
        r.set(4, () => {
            throw "no";
        });
        expect(r.get()).toBe(3);
    });

    test("an effect reading a resource is unlinked when disposed mid-load and never runs again", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        let runs = 0;
        const app = root((c) => {
            c.effect((c) => {
                c.val(r);
                runs++;
            });
        });
        app.dispose();
        d.resolve(1);
        await settle();
        r.set(2);
        expect(runs).toBe(1);
    });

    test("a waiter disposed in the same batch as the write that would resume it isn't resumed", async () => {
        const r = resource(0, () => new Promise(() => {}));
        let resumed = 0;
        const app = root((c) => {
            c.spawn((c) => {
                c.suspend(r, () => {
                    resumed++;
                });
            });
        });
        batch(() => {
            app.dispose();
            r.set(5);
        });
        await settle();
        expect(resumed).toBe(0);
        expect(r.get()).toBe(5);
    });
});

describe("the server's value", () => {
    /** README: "r.set(value), a plain write ... is also the server's value from then on". */
    test("a plain write then a failing save in one batch: falls back to the plain write", () => {
        const r = resource(0);
        batch(() => {
            r.set(3);
            r.set(4, () => {
                throw "no";
            });
        });
        expect(r.get()).toBe(3);
        expect(r.is(ERROR)).toBe(true);
    });

    test("a deferred resource: a save that succeeds, then one that fails, falls back to the first save's answer", () => {
        const r = resource(1, () => 99, DEFER);
        r.set(2, () => 5);
        r.set(3, () => {
            throw "no";
        });
        expect(r.get()).toBe(5);
    });

    test("an async save's correction is the server's value a later failing save falls back to", async () => {
        const d = deferred();
        const r = resource(0);
        r.set(1, () => d.promise);
        d.resolve(10);
        await settle();
        expect(r.get()).toBe(10);
        r.set(2, () => Promise.reject("no"));
        await settle();
        expect(r.get()).toBe(10);
        expect(r.is(ERROR)).toBe(true);
    });

    test("a load superseded by a plain write: a later failing save falls back to the write", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        r.set(7);
        d.resolve(1);
        await settle();
        r.set(8, () => Promise.reject("no"));
        await settle();
        expect(r.get()).toBe(7);
    });

    test("save-only r.set(fn) on a failed save gets the fallback value as current", () => {
        const r = resource(0);
        r.set(1, () => {
            throw "no";
        });
        let current;
        r.set((c, cur) => {
            current = cur;
            return cur + 1;
        });
        expect(current).toBe(0);
        expect(r.get()).toBe(1);
        expect(r.is(ERROR)).toBe(false);
    });
});

describe("more loads, saves and writes", () => {
    test("a callback loader rejecting with a Defect keeps its identity in c.rejected()", async () => {
        const joined = thrown(() => {
            root((c) => {
                c.panic("p");
            });
        });
        let rej;
        const r = resource(0, (c) => {
            c.suspend((_, no) => {
                rej = no;
            });
        });
        rej(joined);
        await settle();
        let err;
        root((c) => {
            c.effect((c) => {
                err = c.rejected(r);
            });
        });
        expect(err).toBe(joined);
    });

    test("a save-only during a stream gets the last yield as current, and the stream's next yield is dropped", async () => {
        const s = manualStream();
        const r = resource(0, () => s);
        s.push(1);
        await settle();
        let current;
        r.set((c, cur) => {
            current = cur;
            return cur + 10;
        });
        expect(current).toBe(1);
        expect(r.get()).toBe(11);
        s.push(2);
        await settle();
        expect(r.get()).toBe(11);
        expect(s.closed).toBe(1);
    });

    test("r.is(LOADING) read untracked inside a reader run by the loading start is true", () => {
        const r = resource(0, () => new Promise(() => {}), DEFER);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                c.val(r);
                seen.push(r.is(LOADING));
            });
        });
        r.refresh();
        expect(seen).toEqual([false, true]);
    });

    test("refresh() on a resource without a loader and r.notify() leave version() unchanged", () => {
        const r = resource(0);
        const v = r.version();
        r.refresh();
        r.notify();
        expect(r.version()).toBe(v);
    });

    test("a deferred resource refreshed in its reader's first run loads after the run, and the reader sees it loading", () => {
        const r = resource(0, () => new Promise(() => {}), DEFER);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                if (seen.length === 0) {
                    r.refresh();
                }
                seen.push([c.val(r), c.pending(r)]);
            });
        });
        expect(seen).toEqual([[0, false], [0, true]]);
    });

    test("an array await of a stream resource and a promise resumes once both have a value", async () => {
        const s = manualStream();
        const r = resource(0, () => s);
        const d = deferred();
        const seen = [];
        root((c) => {
            c.spawn(async (c) => {
                seen.push(await c.suspend([r, d.promise]));
            });
        });
        d.resolve("p");
        await settle();
        expect(seen).toEqual([]);
        s.push(1);
        await settle();
        expect(seen).toEqual([[1, "p"]]);
    });

    /** README: "A plain write to a resource that is loading ... settles it with the written value, even an equal one". */
    test("an equal plain write while a save-only is in flight ends loading; the save's answer is ignored", async () => {
        const d = deferred();
        const r = resource(3);
        r.set(() => d.promise);
        expect(r.is(LOADING)).toBe(true);
        r.set(3);
        expect(r.is(LOADING)).toBe(false);
        d.resolve(9);
        await settle();
        expect(r.get()).toBe(3);
    });

    test("an optimistic save of an equal value that confirms synchronously runs no readers", () => {
        const r = resource(3);
        let runs = 0;
        root((c) => {
            c.effect((c) => {
                c.val(r);
                runs++;
            });
        });
        const v = r.version();
        r.set(3, () => {});
        expect(runs).toBe(1);
        expect(r.version()).toBe(v + 1);
        expect(r.is(LOADING)).toBe(false);
    });

    test("two refreshes in one batch: both loads start, the first is aborted, the second wins", async () => {
        const loads = [];
        const r = resource(0, (c) => {
            const d = deferred();
            loads.push({ d, ctrl: c.controller() });
            return d.promise;
        }, DEFER);
        batch(() => {
            r.refresh();
            r.refresh();
        });
        expect(loads.length).toBe(2);
        expect(loads[0].ctrl.signal.aborted).toBe(true);
        loads[1].d.resolve(2);
        loads[0].d.resolve(1);
        await settle();
        expect(r.get()).toBe(2);
    });

    test("a load resolving to a Defect object holds it as a value, not as an error", async () => {
        const defect = thrown(() => {
            root((c) => {
                c.panic("p");
            });
        });
        const r = resource(0, () => Promise.resolve(defect));
        await settle();
        expect(r.is(ERROR)).toBe(false);
        let v;
        root((c) => {
            c.effect((c) => {
                v = c.val(r);
            });
        });
        expect(v).toBe(defect);
    });

    test("a loader that throws a REFUSE Defect keeps it as it is: c.rejected() gives that Defect", () => {
        let refused;
        root((c) => {
            const t = c.compute((c) => c.refuse("nope"));
            c.effect((c) => {
                refused = c.rejected(t);
            });
        });
        const r = resource(0, () => {
            throw refused;
        });
        let err;
        root((c) => {
            c.effect((c) => {
                err = c.rejected(r);
            });
        });
        expect(err).toBe(refused);
    });

    /** README: a save's c.suspend() "returns the promise as it is"; a save-only "runs fn(c, current)". */
    test("a save-only returning a promise that resolves undefined confirms the current value and ends loading", async () => {
        const r = resource(4);
        r.set(() => Promise.resolve());
        expect(r.is(LOADING)).toBe(true);
        await settle();
        expect(r.get()).toBe(4);
        expect(r.is(LOADING)).toBe(false);
        r.set(5, () => {
            throw "no";
        });
        expect(r.get()).toBe(4);
    });

    test("a save started while a failed load is held: the save fn's prev is the server's value, and readers stop throwing", () => {
        const r = resource(2, () => {
            throw "load";
        });
        let prev;
        let v;
        root((c) => {
            c.effect((c) => {
                if (c.rejected(r) === null) {
                    v = c.val(r);
                }
            });
        });
        r.set((c, cur) => {
            prev = cur;
            return Promise.resolve(cur + 1);
        });
        expect(prev).toBe(2);
        expect(v).toBe(2);
        expect(r.is(ERROR)).toBe(false);
    });
});

describe("readers that await a settled resource", () => {
    /** Decided 2026-11-22, was UNSURE: README 1092 says c.suspend() of a settled task (or resource) "returns the value synchronously", so `await c.suspend(r)` resumes a microtask later with no guard: a run that was re-run or disposed in between still resumes. README 379 says "when a node runs again or is disposed, whatever its previous run was waiting on is dropped", README 1360 "a node that has been disposed never resumes, whatever it waits on", and docs/1.0-api.md §2 lists `await c.suspend(x)` as supported by the guard. Which rule wins? */
    test("a spawn re-run or disposed before `await c.suspend(settledResource)` resumes never resumes the old run", async () => {
        const r = resource(0);
        const log = [];
        let run = 0;
        const app = root((c) => {
            c.spawn(async (c) => {
                const me = ++run;
                const v = await c.suspend(r);
                log.push(me + ":" + v);
            });
        });
        r.set(1);
        r.set(2);
        await settle();
        expect(log).toEqual(["3:2"]);
        r.set(3);
        app.dispose();
        await settle();
        expect(log).toEqual(["3:2"]);
    });

    test("control: the callback form drops a stale run's callback on a settled resource", async () => {
        const r = resource(0);
        const log = [];
        let run = 0;
        root((c) => {
            c.spawn((c) => {
                const me = ++run;
                c.suspend(r, (v) => {
                    log.push(me + ":" + v);
                });
            });
        });
        r.set(1);
        r.set(2);
        await settle();
        expect(log).toEqual(["1:0", "2:1", "3:2"]);
    });
});

describeSrc("engine state after resource scenarios", () => {
    test("a plain write clears the aborted load controller from the channel", async () => {
        let ctrl;
        const r = resource(0, (c) => {
            ctrl = c.controller();
            return new Promise(() => {});
        });
        r.set(1);
        expect(ctrl.signal.aborted).toBe(true);
        expect(r._chan._controller).toBe(null);
    });

    test("after a load settles, the server's value and its activation are the load's", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        d.resolve(5);
        await settle();
        expect(r._svalue).toBe(5);
        expect(r._stime).toBe(r._time);
    });

    test("waiters disposed while a resource loads leave no entries once it settles", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        const apps = [];
        for (let i = 0; i < 5; i++) {
            apps.push(root((c) => {
                c.spawn(async (c) => {
                    await c.suspend(r);
                });
                c.spawn((c) => {
                    c.suspend(r, () => {});
                });
            }));
        }
        for (const app of apps) {
            app.dispose();
        }
        d.resolve(1);
        await settle();
        const waiters = r._chan._waiters;
        expect(waiters === null || waiters.length === 0).toBe(true);
        expect(r._sub1).toBe(null);
        expect(r._subs === null || r._subs.length === 0).toBe(true);
    });

    test("a failed save leaves no fault behind once a plain write clears it", () => {
        const r = resource(0);
        r.set(1, () => {
            throw "no";
        });
        expect(r._fault).not.toBe(null);
        r.set(2);
        expect(r._fault).toBe(null);
        expect(r.is(ERROR)).toBe(false);
    });
});

describe("more readers", () => {
    test("c.pending(r) inside a compute: an effect over the compute follows the load", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        const seen = [];
        root((c) => {
            const busy = c.compute((c) => c.pending(r));
            c.effect((c) => {
                seen.push(c.val(busy));
            });
        });
        d.resolve(1);
        await settle();
        expect(seen).toEqual([true, false]);
    });

    /** README: "the callback runs synchronously ... after everything that depends on the task has been marked stale. So a read inside the callback sees the graph as it is after the settle." */
    test("a callback waiter reading a compute over the resource in onResolve sees the new value", async () => {
        const d = deferred();
        const r = resource(1, () => d.promise);
        let inCallback;
        root((c) => {
            const doubled = c.compute((c) => c.val(r) * 2);
            c.spawn((c) => {
                c.suspend(r, () => {
                    inCallback = c.val(doubled);
                });
            });
        });
        d.resolve(5);
        await settle();
        expect(inCallback).toBe(10);
    });

    test("a resource made in a compute whose loader throws doesn't fail the compute", () => {
        let cmp;
        root((c) => {
            cmp = c.compute(() => {
                const r = resource(0, () => {
                    throw "load";
                });
                return r.is(ERROR) ? "failed" : "ok";
            });
        });
        expect(cmp.get()).toBe("failed");
        expect(cmp.is(ERROR)).toBe(false);
    });

    test("a waiter on a stream that ends without yielding resumes with the value the load started from", async () => {
        const s = manualStream();
        const r = resource(3, () => s);
        const seen = [];
        root((c) => {
            c.spawn(async (c) => {
                seen.push(await c.suspend(r));
            });
        });
        s.end();
        await settle();
        expect(seen).toEqual([3]);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a task over a resource with c.val follows an optimistic save and its failure", async () => {
        const d = deferred();
        const r = resource(1);
        let t;
        const seen = [];
        root((c) => {
            t = c.task((c) => c.val(r) * 10);
            c.effect((c) => {
                seen.push(c.val(t));
            });
        });
        r.set(2, () => d.promise);
        d.reject("no");
        await settle();
        expect(seen).toEqual([10, 20, 10]);
        expect(r.is(ERROR)).toBe(true);
    });

    test("an effect created after a failed save sees the error at once, and a refresh clears it", () => {
        let n = 0;
        const r = resource(0, () => ++n, DEFER);
        r.set(5, () => {
            throw "no";
        });
        const seen = [];
        root((c) => {
            c.effect((c) => {
                const err = c.rejected(r);
                seen.push([c.val(r), err === null ? null : err.error]);
            });
        });
        r.refresh();
        expect(seen).toEqual([[0, "no"], [1, null]]);
    });
});

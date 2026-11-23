import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, PANIC } from "#anod";

/**
 * Break-it round 7: resources in ordinary app code. Loading a list,
 * loading and error states, optimistic saves, refresh, reloading on a
 * filter, live streams, and the readers of a resource. Every test names
 * the rule it checks and where it is documented.
 */

const tick = () => Promise.resolve();
const settle = async () => {
    for (let i = 0; i < 10; i++) {
        await tick();
    }
};

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/**
 * An async iterable whose values are pushed by the test. Values pushed
 * before next() asks for them are buffered; once return() closed it,
 * pushes are ignored.
 */
function liveStream() {
    const waiting = [];
    const buffer = [];
    const s = {
        closed: 0,
        push(value) {
            s.deliver({ value, done: false });
        },
        end(value) {
            s.deliver({ value, done: true });
        },
        fail(err) {
            s.deliver({ err });
        },
        deliver(item) {
            if (s.closed > 0) {
                return;
            }
            if (waiting.length > 0) {
                const d = waiting.shift();
                if ("err" in item) {
                    d.reject(item.err);
                } else {
                    d.resolve(item);
                }
            } else {
                buffer.push(item);
            }
        },
        [Symbol.asyncIterator]() {
            return {
                next() {
                    if (buffer.length > 0) {
                        const item = buffer.shift();
                        return "err" in item ? Promise.reject(item.err) : Promise.resolve(item);
                    }
                    const d = deferred();
                    waiting.push(d);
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

/** A loader whose loads are answered by the test, one deferred each. */
function manualLoader() {
    const loads = [];
    const fn = (c) => {
        const d = deferred();
        d.signal = c.controller().signal;
        loads.push(d);
        return c.suspend(d.promise);
    };
    return { loads, fn };
}

/** A fake server: requests answered by the test, in any order. */
function fakeApi() {
    const requests = [];
    return {
        requests,
        call(fn) {
            const d = deferred();
            requests.push({ d, fn });
            return d.promise;
        },
        answer(i = 0) {
            const q = requests.splice(i, 1)[0];
            q.d.resolve(q.fn());
        },
        fail(i = 0, err = new Error("down")) {
            const q = requests.splice(i, 1)[0];
            q.d.reject(err);
        }
    };
}

/** Records [value, loading, error] each time an effect over r runs. */
function watch(r) {
    const seen = [];
    root((c) => {
        c.effect((c) => {
            const err = c.rejected(r);
            const loading = c.pending(r);
            let value;
            try {
                value = c.val(r);
            } catch (e) {
                value = "E";
            }
            seen.push([value, loading, err !== null]);
        });
    });
    return seen;
}

describe("README examples, run as written", () => {
    /** README 1371-1388 (manual versioning): each save sends its own version(), and the server's answer is the value. */
    test("the likes example sends the save's version and settles with the server's count", async () => {
        const sent = [];
        const replies = [];
        const fetch = (url, init) => {
            sent.push({ url, version: init.headers["X-Version"], body: JSON.parse(init.body) });
            const d = deferred();
            replies.push(d);
            return d.promise;
        };
        let likes;
        root((c) => {
            likes = resource(0);
            likes.set(likes.get() + 1, async (c, optimistic) => {
                const version = c.version();
                const res = await c.suspend(
                    fetch("/api/likes", {
                        method: "POST",
                        headers: { "X-Version": String(version) },
                        body: JSON.stringify({ count: optimistic })
                    })
                );
                return (await res.json()).count;
            });
        });
        expect(likes.get()).toBe(1);
        expect(likes.is(LOADING)).toBe(true);
        expect(sent).toEqual([{ url: "/api/likes", version: String(likes.version()), body: { count: 1 } }]);
        replies[0].resolve({ json: () => Promise.resolve({ count: 41 }) });
        await settle();
        expect(likes.get()).toBe(41);
        expect(likes.is(LOADING)).toBe(false);
    });

    /** README 389-420: the resource example with fetch and a reload button, using its own loader and save code. */
    test("the resource section example: load, add, reload, with fetch and the controller's signal", async () => {
        const calls = [];
        const fetch = (url, init = {}) => {
            const d = deferred();
            calls.push({ url, method: init.method || "GET", body: init.body, signal: init.signal, d });
            return d.promise;
        };
        const reply = (i, data) => calls[i].d.resolve({ json: () => Promise.resolve(data) });
        const button = {};
        const document = { querySelector: () => button };
        const log = [];
        const console = { log: (...args) => log.push(args.join(" ").trim()) };
        root((c) => {
            const todos = resource([], async (c) => {
                const res = await c.suspend(fetch("/api/todos", { signal: c.controller().signal }));
                return res.json();
            });

            function add(text) {
                todos.set((list) => [...list, text], async (c) => {
                    await c.suspend(fetch("/api/todos", { method: "POST", body: text }));
                });
            }

            c.effect((c) => {
                const list = c.val(todos);
                const failed = c.rejected(todos);
                console.log(list.join(", "), c.pending(todos) ? "(saving)" : "", failed ? "(not saved)" : "");
            });

            document.querySelector("#reload").onclick = () => todos.refresh();
            button.add = add;
        });
        reply(0, ["milk"]);
        await settle();
        button.add("eggs");
        calls[1].d.resolve({});
        await settle();
        button.add("jam");
        calls[2].d.reject(new Error("offline"));
        await settle();
        button.onclick();
        expect(calls[3].signal.aborted).toBe(false);
        reply(3,["milk", "eggs", "tea"]);
        await settle();
        expect(log).toEqual([
            "(saving)",
            "milk",
            "milk, eggs (saving)",
            "milk, eggs",
            "milk, eggs, jam (saving)",
            "milk, eggs  (not saved)",
            "milk, eggs (saving)",
            "milk, eggs, tea"
        ]);
        expect(calls.map((x) => x.method)).toEqual(["GET", "POST", "POST", "GET"]);
    });
});

describe("loading, refreshing and reloading on a filter", () => {
    /** README 422: with DEFER the loader waits for refresh(); README 1779 doc: refresh() inside a run is queued. The loader reads the filter with get(). */
    test("a DEFER resource reloaded by an effect on a filter: one load per filter value", async () => {
        const filter = signal("open");
        const { loads, fn } = manualLoader();
        const asked = [];
        const todos = resource([], (c, prev) => {
            asked.push(filter.get());
            return fn(c, prev);
        }, DEFER);
        const seen = [];
        root((c) => {
            c.effect(filter, () => todos.refresh());
            c.effect((c) => {
                seen.push([c.val(todos).join(","), c.pending(todos)]);
            });
        });
        loads[0].resolve(["a"]);
        await settle();
        c.set(filter, "done");
        loads[1].resolve(["b", "c"]);
        await settle();
        expect(asked).toEqual(["open", "done"]);
        /** Changed 2026-11-23 (snapshot): the root fn is a run; the refresh it asked for lands when it returns, after the reader's first run. */
        expect(seen).toEqual([["", false], ["", true], ["a", false], ["a", true], ["b,c", false]]);
    });

    /**
     * UNSURE: a loader can't track signals (LoaderContext has no val(),
     * types/internal.d.ts 412), so reloading on a filter needs an effect
     * that calls refresh(). Without DEFER, that effect's first run starts
     * a second load at creation that aborts the first: every page load
     * makes two requests. Is `resource(seed, loader, DEFER)` plus the
     * effect the intended pattern, and should the README say so?
     */
    test("without DEFER, an effect that refreshes on a filter makes a second load at creation, aborting the first", async () => {
        const filter = signal("open");
        const { loads, fn } = manualLoader();
        const todos = resource([], fn);
        root((c) => {
            c.effect(filter, () => todos.refresh());
        });
        expect(loads.length).toBe(2);
        expect(loads[0].signal.aborted).toBe(true);
        loads[1].resolve(["a"]);
        await settle();
        expect(todos.get()).toEqual(["a"]);
    });

    /** README 10 and 400: a newer load replaces an older one; the older is aborted and its late answer never lands. */
    test("three quick filter changes: only the last load lands, the others are aborted", async () => {
        const filter = signal(0);
        const { loads, fn } = manualLoader();
        const r = resource(null, fn, DEFER);
        const seen = [];
        root((c) => {
            c.effect(filter, () => r.refresh());
            c.effect((c) => {
                seen.push([c.val(r), c.pending(r)]);
            });
        });
        c.set(filter, 1);
        c.set(filter, 2);
        expect(loads.map((d) => d.signal.aborted)).toEqual([true, true, false]);
        loads[2].resolve("two");
        loads[0].resolve("zero");
        loads[1].resolve("one");
        await settle();
        expect(r.get()).toBe("two");
        /** Changed 2026-11-23 (snapshot): the root fn is a run; the refresh it asked for lands when it returns, after the reader's first run. */
        expect(seen).toEqual([[null, false], [null, true], ["two", false]]);
    });

    /** README 389-420 and 1179: a task that awaits a resource follows its loads and saves; c.pending(task) shows each. */
    test("a task deriving from a resource follows load, refresh and an optimistic save", async () => {
        const { loads, fn } = manualLoader();
        const r = resource([], fn);
        const seen = [];
        root((c) => {
            const shown = c.task(async (c) => (await c.suspend(r)).map((x) => x.toUpperCase()));
            c.effect((c) => {
                seen.push([c.val(shown), c.pending(shown)]);
            });
        });
        loads[0].resolve(["a"]);
        await settle();
        r.refresh();
        loads[1].resolve(["a", "b"]);
        await settle();
        const save = deferred();
        r.set((l) => [...l, "c"], () => save.promise);
        save.resolve();
        await settle();
        expect(seen).toEqual([
            [void 0, true],
            [["A"], false],
            [["A"], true],
            [["A", "B"], false],
            [["A", "B"], true],
            [["A", "B", "C"], false]
        ]);
    });

    /** README 436 and 948: a failed load throws on read; an effect's own handler keeps it alive, and the refresh runs it again. */
    test("an effect with its own recover() survives a failed load and shows the refreshed list", async () => {
        const { loads, fn } = manualLoader();
        const r = resource([], fn);
        const seen = [];
        const errors = [];
        root((c) => {
            c.effect((c) => {
                c.recover((err) => {
                    errors.push(err.error);
                });
                seen.push(c.val(r));
            });
        });
        loads[0].reject("down");
        await settle();
        r.refresh();
        loads[1].resolve(["a"]);
        await settle();
        expect(errors).toEqual(["down"]);
        expect(seen).toEqual([[], [], ["a"]]);
    });

    /** README 1360: a spawn awaiting a resource whose load fails gets the Defect; its handler takes it, and it re-runs on the next load. */
    test("a spawn with its own recover() gets the failed load, then the refreshed value", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                c.recover((err) => {
                    got.push("failed: " + err.error);
                });
                got.push(await c.suspend(r));
            });
        });
        loads[0].reject("down");
        await settle();
        r.refresh();
        loads[1].resolve(7);
        await settle();
        expect(got).toEqual(["failed: down", 7]);
    });

    /** README 436: the next successful load replaces a failed load's error, and readers of c.rejected() see it clear. */
    test("is(ERROR) and c.rejected() follow a failed load and a successful refresh", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(1, fn);
        const errs = [];
        root((c) => {
            c.effect((c) => {
                const e = c.rejected(r);
                errs.push(e === null ? null : e.error);
            });
        });
        loads[0].reject("x");
        await settle();
        expect(r.is(ERROR)).toBe(true);
        r.refresh();
        loads[1].resolve(2);
        await settle();
        expect(r.is(ERROR)).toBe(false);
        expect(errs[0]).toBe(null);
        expect(errs).toContain("x");
        expect(errs[errs.length - 1]).toBe(null);
    });
});

describe("optimistic saves in a todo list", () => {
    /** README 426-430: r.set(value, fn) shows value at once, loading; what the save returns is the server's value. */
    test("add: readers see the optimistic list loading, then the list the server returned", async () => {
        const api = fakeApi();
        const todos = resource(["a"]);
        const seen = watch(todos);
        todos.set((l) => [...l, "b?"], async (c) => await c.suspend(api.call(() => ["a", "b"])));
        expect(todos.get()).toEqual(["a", "b?"]);
        expect(todos.is(LOADING)).toBe(true);
        api.answer();
        await settle();
        expect(seen).toEqual([
            [["a"], false, false],
            [["a", "b?"], true, false],
            [["a", "b"], false, false]
        ]);
    });

    /** README 434: the newest save that fails falls back to the server's value, which the last successful save returned. */
    test("the server's value is what the last save returned: a later failing save falls back to it", async () => {
        const api = fakeApi();
        const todos = resource(["a"]);
        todos.set((l) => [...l, "b?"], async (c) => await c.suspend(api.call(() => ["a", "b"])));
        api.answer();
        await settle();
        todos.set((l) => [...l, "c?"], async (c) => await c.suspend(api.call(() => null)));
        api.fail();
        await settle();
        expect(todos.get()).toEqual(["a", "b"]);
        expect(todos.is(ERROR)).toBe(true);
    });

    /** README 412-417: a save that returns nothing confirms the optimistic value as the server's. */
    test("toggle with a save that returns nothing: confirmed; a later failing save falls back to the toggled list", async () => {
        const api = fakeApi();
        const todos = resource([{ id: 1, done: false }]);
        const toggled = (l) => l.map((t) => ({ ...t, done: !t.done }));
        todos.set(toggled, async (c) => {
            await c.suspend(api.call(() => void 0));
        });
        api.answer();
        await settle();
        const confirmed = todos.get();
        expect(confirmed).toEqual([{ id: 1, done: true }]);
        todos.set(toggled, async (c) => {
            await c.suspend(api.call(() => void 0));
        });
        api.fail();
        await settle();
        expect(todos.get()).toBe(confirmed);
    });

    /** README 434: a failed save reports through is(ERROR) and c.rejected(); get() and c.val() return the fallback; the next write clears the error. */
    test("a failed add: the error is reported without losing the list, and the next add clears it at once", async () => {
        const api = fakeApi();
        const todos = resource(["a"]);
        const seen = watch(todos);
        const add = (t) => todos.set((l) => [...l, t], async (c) => {
            await c.suspend(api.call(() => void 0));
        });
        add("b");
        api.fail(0, new Error("offline"));
        await settle();
        expect(todos.get()).toEqual(["a"]);
        let err = null;
        root((c) => {
            c.effect((c) => {
                err = c.rejected(todos);
            });
        });
        expect(err.type).toBe(PANIC);
        expect(err.error.message).toBe("offline");
        add("c");
        expect(todos.is(ERROR)).toBe(false);
        expect(err).toBe(null);
        api.answer();
        await settle();
        expect(seen).toEqual([
            [["a"], false, false],
            [["a", "b"], true, false],
            [["a"], false, true],
            [["a", "c"], true, false],
            [["a", "c"], false, false]
        ]);
    });

    /** README 1072 and 430: a spawn that awaits a resource waits while it loads, so it only ever sees confirmed values. */
    test("a spawn awaiting the list sees the loaded list and the saved one, never the optimistic guess", async () => {
        const api = fakeApi();
        const { loads, fn } = manualLoader();
        const todos = resource([], fn);
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                got.push(await c.suspend(todos));
            });
        });
        loads[0].resolve(["a"]);
        await settle();
        todos.set((l) => [...l, "b?"], async (c) => await c.suspend(api.call(() => ["a", "b"])));
        await settle();
        api.answer();
        await settle();
        expect(got).toEqual([["a"], ["a", "b"]]);
    });

    /** README 1393 (consistency): computes over a resource and the resource itself agree in every reader run, through loads, saves, streams and writes. */
    test("an effect reading the list, a count compute and a busy compute never sees them disagree", async () => {
        let s = null;
        const { loads, fn } = manualLoader();
        const r = resource([], (c, prev) => {
            if (loads.length === 2 && s === null) {
                s = liveStream();
                return s;
            }
            return fn(c, prev);
        });
        const glitches = [];
        const frames = [];
        root((c) => {
            const count = c.compute((c) => c.val(r).length);
            const busy = c.compute((c) => c.pending(r));
            c.effect((c) => {
                const list = c.val(r);
                const n = c.val(count);
                const b = c.val(busy);
                const p = c.pending(r);
                if (list.length !== n || b !== p) {
                    glitches.push([list, n, b, p]);
                }
                frames.push(list.join("") + (p ? "…" : ""));
            });
        });
        loads[0].resolve(["a"]);
        await settle();
        const save = deferred();
        r.set((l) => [...l, "b"], () => save.promise);
        r.refresh();
        loads[1].resolve(["x", "y"]);
        await settle();
        save.resolve(["a", "b"]);
        await settle();
        r.refresh();
        s.push(["s"]);
        await settle();
        s.push(["s", "t"]);
        await settle();
        r.set(["p"]);
        batch(() => {
            r.set(["q"]);
            r.set((c, cur) => [...cur, "r"]);
        });
        expect(glitches).toEqual([]);
        expect(frames).toEqual(["…", "a", "ab…", "xy", "xy…", "s", "st", "p", "qr"]);
    });

    /** README 434 and 400: a refresh made from a save's continuation is the newest activation; the save's answer doesn't override it. */
    test("an optimistic delete whose save refreshes the list when done", async () => {
        const { loads, fn } = manualLoader();
        const r = resource([], fn);
        const seen = watch(r);
        loads[0].resolve(["a", "b"]);
        await settle();
        const del = deferred();
        r.set((l) => l.filter((x) => x !== "a"), async (c) => {
            await c.suspend(del.promise);
            r.refresh();
        });
        del.resolve();
        await settle();
        expect(r.is(LOADING)).toBe(true);
        loads[1].resolve(["b", "c"]);
        await settle();
        expect(seen).toEqual([
            [[], true, false],
            [["a", "b"], false, false],
            [["b"], true, false],
            [["b", "c"], false, false]
        ]);
    });

    /** README 428: r.set(fn) is a save with no optimistic value: the current value stays while it loads. Pagination appends. */
    test("load more with a save-only: the current page stays visible while the next one loads", async () => {
        const api = fakeApi();
        const r = resource([1, 2]);
        const seen = watch(r);
        r.set(async (c, current) => [...current, ...(await c.suspend(api.call(() => [3, 4])))]);
        api.answer();
        await settle();
        r.set(async (c, current) => [...current, ...(await c.suspend(api.call(() => [5])))]);
        api.answer();
        await settle();
        expect(seen).toEqual([
            [[1, 2], false, false],
            [[1, 2], true, false],
            [[1, 2, 3, 4], false, false],
            [[1, 2, 3, 4], true, false],
            [[1, 2, 3, 4, 5], false, false]
        ]);
    });

    /** README 377 (an updater at idle is called immediately) and internal.d.ts 205: the save fn gets the optimistic value the updater made. */
    test("r.set(updater, fn) at idle calls the updater once, with the current value, and the fn gets its result", () => {
        const r = resource(1);
        let calls = 0;
        const got = [];
        r.set((v) => {
            calls++;
            return v + 1;
        }, (c, optimistic) => {
            got.push(optimistic);
        });
        expect(calls).toBe(1);
        expect(got).toEqual([2]);
        expect(r.get()).toBe(2);
    });

    /** New this week: an updater that throws at idle throws its own value before anything starts, so a load in flight goes on. */
    test("r.set(updater, fn) whose updater throws leaves the load in flight running and not aborted", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        const version = r.version();
        let thrown = null;
        try {
            r.set(() => {
                throw "nope";
            }, () => 1);
        } catch (e) {
            thrown = e;
        }
        expect(thrown).toBe("nope");
        expect(loads[0].signal.aborted).toBe(false);
        expect(r.version()).toBe(version);
        expect(r.is(LOADING)).toBe(true);
        loads[0].resolve(4);
        await settle();
        expect(r.get()).toBe(4);
    });

    /** README 426 and 434: an updater after a failed save starts from the fallback value. */
    test("an add after a failed add starts from the list the value fell back to", async () => {
        const api = fakeApi();
        const r = resource(["a"]);
        const add = (t) => r.set((l) => [...l, t], async (c) => {
            await c.suspend(api.call(() => void 0));
        });
        add("b");
        api.fail();
        await settle();
        add("c");
        expect(r.get()).toEqual(["a", "c"]);
        api.answer();
        await settle();
        expect(r.get()).toEqual(["a", "c"]);
        expect(r.is(ERROR)).toBe(false);
    });

    /** README 432: saves run to completion; only the newest sets the value. A double click answered in order. */
    test("two adds answered in order: the second one's answer is the value, and readers saw each step", async () => {
        const api = fakeApi();
        const server = ["a"];
        const r = resource(["a"]);
        const seen = watch(r);
        const add = (t) => r.set((l) => [...l, t + "?"], async (c) => await c.suspend(api.call(() => {
            server.push(t);
            return server.slice();
        })));
        add("b");
        add("c");
        api.answer();
        await settle();
        expect(r.is(LOADING)).toBe(true);
        api.answer();
        await settle();
        expect(r.get()).toEqual(["a", "b", "c"]);
        expect(seen).toEqual([
            [["a"], false, false],
            [["a", "b?"], true, false],
            [["a", "b?", "c?"], true, false],
            [["a", "b", "c"], false, false]
        ]);
    });
});

describe("plain writes during loads and saves", () => {
    /** README 440: a plain write discards what the load produces later, ends loading, and resumes the nodes waiting on it. */
    test("a plain write while the list loads: readers and a waiting spawn see the write; the load's answer is dropped", async () => {
        const { loads, fn } = manualLoader();
        const r = resource([], fn);
        const seen = watch(r);
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                got.push(await c.suspend(r));
            });
        });
        r.set(["cached"]);
        expect(loads[0].signal.aborted).toBe(true);
        loads[0].resolve(["late"]);
        await settle();
        expect(r.get()).toEqual(["cached"]);
        expect(got).toEqual([["cached"]]);
        expect(seen).toEqual([[[], true, false], [["cached"], false, false]]);
    });

    /** README 432 and 440: a plain write during a save supersedes it, but the save still runs to completion. */
    test("a plain write during a save: the save's continuation still runs, and its answer is ignored", async () => {
        const api = fakeApi();
        const r = resource(0);
        const ran = [];
        r.set(1, async (c) => {
            const v = await c.suspend(api.call(() => 10));
            ran.push(v);
            return v;
        });
        r.set(5);
        expect(r.is(LOADING)).toBe(false);
        api.answer();
        await settle();
        expect(ran).toEqual([10]);
        expect(r.get()).toBe(5);
    });

    /** README 436: after a failed load, a plain write replaces the error, and a later failing save falls back to the write. */
    test("a plain write after a failed load clears it, and becomes what a failing save falls back to", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        loads[0].reject("x");
        await settle();
        r.set(3);
        expect(r.is(ERROR)).toBe(false);
        expect(r.get()).toBe(3);
        r.set(4, () => {
            throw "no";
        });
        expect(r.get()).toBe(3);
        expect(r.is(ERROR)).toBe(true);
    });

    /** README 440 and 686: a write made in a cleanup, as on unmount, is a plain write: it supersedes the load for readers elsewhere. */
    test("a page that resets the list from its cleanup on unmount: other readers see the reset, the load is dropped", async () => {
        const { loads, fn } = manualLoader();
        const r = resource([], fn);
        const seen = watch(r);
        const page = root((c) => {
            c.effect((c) => {
                c.val(r);
                c.cleanup(() => r.set(["reset"]));
            });
        });
        page.dispose();
        expect(r.is(LOADING)).toBe(false);
        loads[0].resolve(["late"]);
        await settle();
        expect(r.get()).toEqual(["reset"]);
        expect(seen).toEqual([[[], true, false], [["reset"], false, false]]);
    });

    /** README 440: a plain write in a batch ends loading at the batch's end, and the readers run once. */
    test("a plain write in a batch with another signal: readers run once, not loading", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        const other = signal("x");
        const seen = [];
        root((c) => {
            c.effect((c) => {
                seen.push([c.val(r), c.val(other), c.pending(r)]);
            });
        });
        batch(() => {
            r.set(1);
            c.set(other, "y");
        });
        loads[0].resolve(9);
        await settle();
        expect(seen).toEqual([[0, "x", true], [1, "y", false]]);
    });
});

describe("refresh during a save", () => {
    /** internal.d.ts 211 and README 432: refresh() runs the loader again; it is newer than the save, whose answer only confirms the server's value. */
    test("refresh while an optimistic save is in flight: the load starts from the optimistic list and wins", async () => {
        const api = fakeApi();
        const { loads, fn } = manualLoader();
        const prevs = [];
        const r = resource(["a"], (c, prev) => {
            prevs.push(prev);
            return fn(c, prev);
        }, DEFER);
        const seen = watch(r);
        r.set((l) => [...l, "b"], async (c) => await c.suspend(api.call(() => ["a", "b"])));
        r.refresh();
        expect(prevs).toEqual([["a", "b"]]);
        api.answer();
        await settle();
        expect(r.is(LOADING)).toBe(true);
        loads[0].resolve(["a", "b", "z"]);
        await settle();
        expect(r.get()).toEqual(["a", "b", "z"]);
        expect(seen).toEqual([
            [["a"], false, false],
            [["a", "b"], true, false],
            [["a", "b", "z"], false, false]
        ]);
    });

    /** README 432: an older save's answer counts as the server's value if no later activation confirmed one; here the load fails after it. */
    test("refresh during a save, the load fails: a later failing save falls back to the first save's answer", async () => {
        const api = fakeApi();
        const { loads, fn } = manualLoader();
        const r = resource(0, fn, DEFER);
        r.set(1, async (c) => await c.suspend(api.call(() => 11)));
        r.refresh();
        api.answer();
        await settle();
        loads[0].reject("x");
        await settle();
        r.set(2, () => {
            throw "no";
        });
        expect(r.get()).toBe(11);
    });
});

describe("live streams", () => {
    /** internal.d.ts 416-421 (a loader may return an AsyncIterable) and README 440: each yield is a value its readers see. */
    test("a live stream feeds an effect, a compute, a waiting spawn and a task, update by update", async () => {
        const s = liveStream();
        const r = resource(0, () => s);
        const eff = [];
        const sp = [];
        const tk = [];
        root((c) => {
            const dbl = c.compute((c) => c.val(r) * 2);
            c.effect((c) => {
                eff.push([c.val(dbl), c.pending(r)]);
            });
            c.spawn(async (c) => {
                sp.push(await c.suspend(r));
            });
            const t = c.task(async (c) => (await c.suspend(r)) + 100);
            c.effect((c) => {
                if (!c.pending(t)) {
                    tk.push(c.val(t));
                }
            });
        });
        s.push(1);
        await settle();
        s.push(2);
        await settle();
        s.push(3);
        await settle();
        expect(eff).toEqual([[0, true], [2, false], [4, false], [6, false]]);
        expect(sp).toEqual([1, 2, 3]);
        expect(tk).toEqual([101, 102, 103]);
    });

    /** New this week, by the signal rule (README 188): a yield === the current value after loading ended runs no readers, not even c.pending() ones. */
    test("an equal yield after loading runs no effect, no c.pending() reader and no waiting spawn", async () => {
        const s = liveStream();
        const r = resource(0, () => s);
        let effRuns = 0;
        let pendRuns = 0;
        let spawnRuns = 0;
        root((c) => {
            c.effect((c) => {
                c.val(r);
                effRuns++;
            });
            c.effect((c) => {
                c.pending(r);
                pendRuns++;
            });
            c.spawn(async (c) => {
                spawnRuns++;
                await c.suspend(r);
            });
        });
        s.push(1);
        await settle();
        const counts = [effRuns, pendRuns, spawnRuns];
        s.push(1);
        await settle();
        expect([effRuns, pendRuns, spawnRuns]).toEqual(counts);
        s.push(2);
        await settle();
        expect(effRuns).toBe(counts[0] + 1);
    });

    /**
     * FIXED 2026-11-22, was EDGE: a stream that yields undefined after loading ended re-runs its readers with an unchanged value.
     * Root cause: src/internal.js:5713-5718 resolveIterator() compares the raw yield (undefined) with
     * node._value before ResourceProto._settle (2729-2731) turns undefined into the current value, so the
     * equal-yield skip never applies, and _settle notifies.
     * Docs: undefined from a load keeps the value (_settle 2727: "A load that gives nothing keeps the value
     * it started from"), and an unchanged value after loading runs no readers (decided this week, signal rule README 188).
     */
    test("a yield of undefined after loading keeps the value and runs no readers", async () => {
        const s = liveStream();
        const r = resource(0, () => s);
        let runs = 0;
        root((c) => {
            c.effect((c) => {
                c.val(r);
                runs++;
            });
        });
        s.push(1);
        await settle();
        expect(runs).toBe(2);
        s.push(void 0);
        await settle();
        expect(r.get()).toBe(1);
        expect(runs).toBe(2);
    });

    /**
     * FIXED 2026-11-22, was EDGE: an async generator loader that ends with `return v`, v === the last yield, re-runs its readers.
     * Root cause: src/internal.js:5697-5698 resolveIterator()'s done branch settles a return value through
     * settleOrQueue() without the equal-value check the yield branch has (5713-5718), and _settle() always notifies.
     * Docs: src/internal.js:5692 "A finished iterator settles with its return value"; after loading ended an
     * unchanged value runs no readers (decided this week, signal rule README 188).
     */
    test("a generator that returns its last yielded value runs no readers for the return", async () => {
        const r = resource(0, async function* () {
            yield 1;
            return 1;
        });
        let runs = 0;
        root((c) => {
            c.effect((c) => {
                c.val(r);
                runs++;
            });
        });
        await settle();
        expect(r.get()).toBe(1);
        expect(r.is(LOADING)).toBe(false);
        expect(runs).toBe(2);
    });

    /** README 400 and internal.d.ts 211: refresh() replaces the stream; the old one is closed at its next yield, which is dropped. */
    test("refresh mid-stream: readers follow the new stream, the old one's next yield is dropped and it is closed", async () => {
        const streams = [];
        const r = resource(0, () => {
            const s = liveStream();
            streams.push(s);
            return s;
        });
        const seen = watch(r);
        streams[0].push(1);
        await settle();
        r.refresh();
        streams[0].push(99);
        streams[1].push(2);
        await settle();
        expect(streams[0].closed).toBe(1);
        expect(r.get()).toBe(2);
        expect(seen).toEqual([[0, true, false], [1, false, false], [1, true, false], [2, false, false]]);
    });

    /** README 436: a stream that throws fails the load; the last yield stays the server's value, and a refresh recovers. */
    test("a stream that drops with an error: readers see the failure, a refresh reconnects", async () => {
        const streams = [];
        const r = resource(0, () => {
            const s = liveStream();
            streams.push(s);
            return s;
        });
        const seen = watch(r);
        streams[0].push(1);
        await settle();
        streams[0].fail(new Error("socket closed"));
        await settle();
        expect(r.is(ERROR)).toBe(true);
        r.refresh();
        streams[1].push(5);
        await settle();
        expect(seen).toEqual([
            [0, true, false],
            [1, false, false],
            ["E", false, true],
            [1, true, false],
            [5, false, false]
        ]);
    });

    /** README 440: a plain write discards the next yield of the stream; the stream is closed then. A refresh reconnects. */
    test("a plain write mid-stream: readers see the write, the stream stops, and refresh starts a new one", async () => {
        const streams = [];
        const r = resource(0, () => {
            const s = liveStream();
            streams.push(s);
            return s;
        });
        const seen = [];
        root((c) => {
            c.effect((c) => {
                seen.push(c.val(r));
            });
        });
        streams[0].push(1);
        await settle();
        r.set(50);
        streams[0].push(2);
        await settle();
        expect(streams[0].closed).toBe(1);
        r.refresh();
        streams[1].push(3);
        await settle();
        /** The refresh's start runs value readers too (internal.js startLoading doc). */
        expect(seen).toEqual([0, 1, 50, 50, 3]);
    });

    /** README 400: a save, like a plain write, replaces the load in flight, a stream included: the stream's next yield is dropped. */
    test("a save made while a stream is live ends the stream; a refresh reconnects", async () => {
        const streams = [];
        const r = resource(0, () => {
            const s = liveStream();
            streams.push(s);
            return s;
        });
        streams[0].push(1);
        await settle();
        r.set(2, () => 2);
        streams[0].push(3);
        await settle();
        expect(r.get()).toBe(2);
        expect(streams[0].closed).toBe(1);
        r.refresh();
        streams[1].push(4);
        await settle();
        expect(r.get()).toBe(4);
    });

    /** README 400: "A load's controller is aborted when a newer load, save or write replaces it", so a socket can close at once. */
    test("a stream loader's controller is aborted by a refresh, before the old stream yields again", async () => {
        const signals = [];
        const r = resource(0, (c) => {
            signals.push(c.controller().signal);
            return liveStream();
        });
        r.refresh();
        expect(signals[0].aborted).toBe(true);
        expect(signals[1].aborted).toBe(false);
    });

    /** README 512 and 10: a run that is re-run drops its old continuation: a slow consumer of a fast stream only finishes the latest. */
    test("a spawn processing each update slowly: an update that arrives meanwhile drops the run in progress", async () => {
        const s = liveStream();
        const r = resource(null, () => s);
        const work = [];
        const done = [];
        root((c) => {
            c.spawn(async (c) => {
                const v = await c.suspend(r);
                const d = deferred();
                work.push(d);
                await c.suspend(d.promise);
                done.push(v);
            });
        });
        s.push("a");
        await settle();
        s.push("b");
        await settle();
        work[0].resolve();
        work[1].resolve();
        await settle();
        expect(done).toEqual(["b"]);
    });

    /** README 400: an async generator loader runs its finally when a newer load replaces it, at its next yield. */
    test("an async generator loader's finally runs when a refresh replaces it", async () => {
        const log = [];
        let n = 0;
        const gates = [];
        const r = resource(0, async function* () {
            const id = ++n;
            try {
                while (true) {
                    const d = deferred();
                    gates.push(d);
                    yield await d.promise;
                }
            } finally {
                log.push("closed " + id);
            }
        });
        await tick();
        gates[0].resolve(1);
        await settle();
        r.refresh();
        await settle();
        gates[1].resolve(2);
        await settle();
        expect(log).toEqual(["closed 1"]);
        expect(r.get()).toBe(1);
    });

    /** README 190: a compute filters a live stream by a signal; changing the filter re-filters without touching the stream. */
    test("a compute filtering a live stream by a signal: the filter changes, the stream goes on", async () => {
        const s = liveStream();
        let loads = 0;
        const r = resource([], () => {
            loads++;
            return s;
        });
        const only = signal("x");
        const seen = [];
        root((c) => {
            const shown = c.compute((c) => c.val(r).filter((m) => m[0] === c.val(only)));
            c.effect((c) => {
                seen.push(c.val(shown).join(","));
            });
        });
        s.push(["x1", "y1"]);
        await settle();
        c.set(only, "y");
        s.push(["x1", "y1", "y2"]);
        await settle();
        expect(loads).toBe(1);
        expect(s.closed).toBe(0);
        expect(seen).toEqual(["", "x1", "y1", "y1,y2"]);
    });
});

describe("resources created in different places", () => {
    /** README 422 ("A loader runs at creation, as a task's fn does") and 1072: a task that makes a resource and awaits it gets the load. */
    test("a task that makes a resource per id and awaits it settles with each load", async () => {
        const id = signal(1);
        const made = [];
        let t;
        root((c) => {
            t = c.task(async (c) => {
                const i = c.val(id);
                const d = deferred();
                const r = resource(0, () => d.promise);
                made.push(d);
                return (await c.suspend(r)) + "@" + i;
            });
            c.effect((c) => {
                c.val(t);
            });
        });
        made[0].resolve("A");
        await settle();
        expect(t.get()).toBe("A@1");
        c.set(id, 2);
        made[1].resolve("B");
        await settle();
        expect(t.get()).toBe("B@2");
        expect(t.is(LOADING)).toBe(false);
    });

    /** README 422: created after an await, at idle, it loads at once, and the spawn that made it can await it. */
    test("a spawn that makes a resource after an await and awaits it gets the loaded value", async () => {
        const out = [];
        const d = deferred();
        root((c) => {
            c.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                const r = resource(0, () => d.promise);
                out.push(r.is(LOADING));
                out.push(await c.suspend(r));
            });
        });
        await settle();
        d.resolve(5);
        await settle();
        expect(out).toEqual([true, 5]);
    });

    /** README 422: a resource made inside another resource's loader loads at once too, and both settle independently. */
    test("a resource made inside another resource's loader", async () => {
        let inner;
        const d1 = deferred();
        const d2 = deferred();
        const outer = resource(0, () => {
            inner = resource(0, () => d2.promise);
            return d1.promise;
        });
        expect([outer.is(LOADING), inner.is(LOADING)]).toEqual([true, true]);
        d2.resolve(2);
        d1.resolve(1);
        await settle();
        expect([outer.get(), inner.get(), outer.is(LOADING), inner.is(LOADING)]).toEqual([1, 2, false, false]);
    });

    /** README 422: a resource made inside a save's fn loads at once, and is not tied to the save. */
    test("a resource made inside a save's fn", async () => {
        let inner;
        const d = deferred();
        const r = resource(0);
        r.set(1, () => {
            inner = resource(0, () => d.promise);
            return 1;
        });
        expect(inner.is(LOADING)).toBe(true);
        d.resolve(9);
        await settle();
        expect(inner.get()).toBe(9);
        expect(inner.is(LOADING)).toBe(false);
    });

    /** New this week: a resource created in a batch doesn't flush it early; a sync loader settles it at once, and readers made in the batch see that. */
    test("a resource with a sync loader made in a batch: queued writes wait for the batch, readers see the loaded value", () => {
        const other = signal(0);
        const seen = [];
        let r;
        batch(() => {
            c.set(other, 1);
            r = resource("seed", () => "loaded");
            root((c) => {
                c.effect((c) => {
                    seen.push([c.val(other), c.val(r), c.pending(r)]);
                });
            });
            expect(other.get()).toBe(0);
            c.set(other, 2);
        });
        expect(seen).toEqual([[0, "loaded", false], [2, "loaded", false]]);
    });

    /** New this week, and README 436: a resource made in a batch whose loader throws fails at once, without flushing the batch. */
    test("a resource with a throwing loader made in a batch fails, and the batch's writes still wait", () => {
        const other = signal(0);
        const seen = [];
        let r;
        batch(() => {
            c.set(other, 1);
            r = resource(0, () => {
                throw "x";
            });
            expect(other.get()).toBe(0);
            root((c) => {
                c.effect((c) => {
                    seen.push([c.val(other), c.rejected(r) !== null]);
                });
            });
        });
        expect(r.is(ERROR)).toBe(true);
        expect(seen).toEqual([[0, true], [1, true]]);
    });

    /** New this week: a resource with a stream loader made in a batch is loading after creation, and nothing flushes early. */
    test("a resource with a stream loader made in a batch is loading, and its first yield settles it", async () => {
        const s = liveStream();
        const other = signal(0);
        let r;
        batch(() => {
            c.set(other, 1);
            r = resource(0, () => s);
            expect(r.is(LOADING)).toBe(true);
            expect(other.get()).toBe(0);
        });
        expect(other.get()).toBe(1);
        s.push(3);
        await settle();
        expect(r.get()).toBe(3);
        expect(r.is(LOADING)).toBe(false);
    });

    /** README 422 and 1360: an effect in a batch that makes a resource; a sibling reads it loading, then loaded. */
    test("an effect made in a batch that makes a resource: a sibling reader follows its load", async () => {
        let r = null;
        const d = deferred();
        const seen = [];
        batch(() => {
            root((c) => {
                c.effect(() => {
                    r = resource(0, () => d.promise);
                });
                c.effect((c) => {
                    seen.push([c.val(r), c.pending(r)]);
                });
            });
        });
        d.resolve(3);
        await settle();
        expect(seen).toEqual([[0, true], [3, false]]);
    });

    /** README 1360 and 10: an effect that makes a resource per run reads only its own; an older run's resource answering late runs nothing. */
    test("an effect that makes a resource per filter value ignores an older resource's late answer", async () => {
        const filter = signal("a");
        const loads = {};
        const seen = [];
        root((c) => {
            c.effect((c) => {
                const f = c.val(filter);
                const d = deferred();
                loads[f] = d;
                const r = resource(null, () => d.promise);
                c.effect((c) => {
                    seen.push([f, c.val(r)]);
                });
            });
        });
        c.set(filter, "b");
        loads.b.resolve("B");
        await settle();
        loads.a.resolve("A");
        await settle();
        expect(seen).toEqual([["a", null], ["b", null], ["b", "B"]]);
    });

    /** README 1360: resources are not owned: one made in a root keeps its value and works after the root is disposed. */
    test("a resource made in a root still takes saves and refreshes after the root is disposed", async () => {
        let r;
        let n = 0;
        const app = root(() => {
            r = resource(0, () => ++n);
        });
        app.dispose();
        r.refresh();
        expect(r.get()).toBe(2);
        r.set(5, async () => 6);
        await settle();
        expect(r.get()).toBe(6);
    });
});

describe("readers of a resource", () => {
    /** README 792: c.pending() takes an array, true while any is loading: a page waiting for two resources. */
    test("a page that waits for users and posts shows loading until both have loaded", async () => {
        const users = manualLoader();
        const posts = manualLoader();
        const u = resource([], users.fn);
        const p = resource([], posts.fn);
        const frames = [];
        root((c) => {
            c.effect((c) => {
                if (c.pending([u, p])) {
                    frames.push("loading");
                    return;
                }
                frames.push(c.val(u).length + "/" + c.val(p).length);
            });
        });
        posts.loads[0].resolve([1, 2]);
        await settle();
        users.loads[0].resolve([1]);
        await settle();
        p.refresh();
        posts.loads[1].resolve([1, 2, 3]);
        await settle();
        expect(frames).toEqual(["loading", "loading", "1/2", "loading", "1/3"]);
    });

    /** README 1113: an array await resumes once both resources have settled, with both values in order. */
    test("a spawn awaiting [users, posts] resumes once, with both", async () => {
        const users = manualLoader();
        const posts = manualLoader();
        const u = resource(null, users.fn);
        const p = resource(null, posts.fn);
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                got.push(await c.suspend([u, p]));
            });
        });
        posts.loads[0].resolve("P");
        await settle();
        expect(got).toEqual([]);
        users.loads[0].resolve("U");
        await settle();
        expect(got).toEqual([["U", "P"]]);
    });

    /** README 1360 and the dispose docs: an effect disposed while the resource loads never runs again and is unlinked. */
    test("a reader disposed while the list loads never runs again; a reader elsewhere does", async () => {
        const { loads, fn } = manualLoader();
        const r = resource([], fn);
        let pageRuns = 0;
        let otherRuns = 0;
        const page = root((c) => {
            c.effect((c) => {
                c.val(r);
                pageRuns++;
            });
        });
        root((c) => {
            c.effect((c) => {
                c.val(r);
                otherRuns++;
            });
        });
        page.dispose();
        loads[0].resolve(["a"]);
        await settle();
        expect(pageRuns).toBe(1);
        expect(otherRuns).toBe(2);
    });

    /** README 432: saves run to completion even when the root of the node that started it is gone; nothing it owned runs. */
    test("a root disposed while its save is in flight: the save lands, the disposed readers don't run", async () => {
        const api = fakeApi();
        const r = resource(0);
        let runs = 0;
        const page = root((c) => {
            c.effect((c) => {
                c.val(r);
                runs++;
            });
            r.set(1, async (c) => await c.suspend(api.call(() => 2)));
        });
        expect(runs).toBe(2);
        page.dispose();
        api.answer();
        await settle();
        expect(r.get()).toBe(2);
        expect(r.is(LOADING)).toBe(false);
        expect(runs).toBe(2);
    });

    /** README 422: a task's fn runs at creation; one that only awaits a resource stays lazy afterwards, and get() follows the resource. */
    test("a lazy task over a resource: get() gives its value once the resource has loaded and after a save", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        let t;
        root((c) => {
            t = c.task(async (c) => (await c.suspend(r)) * 10);
        });
        expect(t.is(LOADING)).toBe(true);
        loads[0].resolve(1);
        await settle();
        expect(t.get()).toBe(10);
        r.set(2, async () => 3);
        t.get();
        await settle();
        expect(t.get()).toBe(30);
        expect(t.is(LOADING)).toBe(false);
    });

    /** Changed 2026-11-23 (snapshot): the contextual-write guard is dropped; the effect re-runs on the value it wrote. */
    test("a bound effect that clamps the resource through a contextual save", async () => {
        const api = fakeApi();
        const r = resource(5);
        const seen = [];
        root((c) => {
            c.effect(r, (v, c) => {
                seen.push(v);
                if (v > 10) {
                    c.set(r, 10, async (c, opt) => await c.suspend(api.call(() => opt)));
                }
            });
        });
        r.set(50);
        expect(r.get()).toBe(10);
        expect(seen).toEqual([5, 50, 10]);
        api.answer();
        await settle();
        expect(r.get()).toBe(10);
        expect(r.is(LOADING)).toBe(false);
        /** The save's end is a change by itself (loading ends), as before. */
        expect(seen).toEqual([5, 50, 10, 10]);
    });

    /** README 430: readers of c.pending(r) alone run when a load starts and when it ends, and an unchanged plain write at idle runs none. */
    test("a spinner that reads only c.pending(r) runs at each start and end, not for an unchanged idle write", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        const spins = [];
        root((c) => {
            c.effect((c) => {
                spins.push(c.pending(r));
            });
        });
        loads[0].resolve(1);
        await settle();
        r.set(1);
        r.refresh();
        loads[1].resolve(2);
        await settle();
        expect(spins).toEqual([true, false, true, false]);
    });

    /** README 1072 and 512: a reader that awaits r each time it changes; a re-run before the await resumes drops the old run. */
    test("a spawn re-run by a filter while awaiting a settled resource resumes only the new run", async () => {
        const r = resource("data");
        const filter = signal(1);
        const done = [];
        root((c) => {
            c.spawn(async (c) => {
                const f = c.val(filter);
                const v = await c.suspend(r);
                done.push(f + ":" + v);
            });
        });
        c.set(filter, 2);
        await settle();
        expect(done).toEqual(["2:data"]);
    });

    /** New this week: `await c.suspend(resource)` is always a guarded promise: a task re-run before it resumes drops the old run. */
    test("a task re-run before `await c.suspend(settledResource)` resumes: only the new run settles it", async () => {
        const r = resource(10);
        const k = signal(1);
        const ran = [];
        let t;
        root((c) => {
            t = c.task(async (c) => {
                const n = c.val(k);
                const v = await c.suspend(r);
                ran.push(n);
                return n * 100 + v;
            });
            c.effect((c) => {
                c.val(t);
            });
        });
        c.set(k, 2);
        await settle();
        expect(ran).toEqual([2]);
        expect(t.get()).toBe(210);
    });

    /** README 434 (nodes waiting on it resume with the fallback) and new this week (a guarded promise also when settled). */
    test("awaiting a resource after a failed save gives the fallback; after a failed load it rejects with the Defect", async () => {
        const bad = resource(0, () => {
            throw "bad";
        });
        const saved = resource(1);
        saved.set(2, () => {
            throw "no";
        });
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                got.push(await c.suspend(saved));
                try {
                    await c.suspend(bad);
                } catch (e) {
                    got.push(e.error);
                }
            });
        });
        await settle();
        expect(got).toEqual([1, "bad"]);
    });

    /** README 430 and new this week: an equal async save and an equal async refresh still tell readers; an equal sync refresh does not. */
    test("equal answers: async save and async refresh run readers for the loading flip; a sync refresh runs none", async () => {
        let mode = "async";
        const r = resource(1, () => (mode === "async" ? Promise.resolve(1) : 1), DEFER);
        let runs = 0;
        root((c) => {
            c.effect((c) => {
                c.val(r);
                runs++;
            });
        });
        r.set(1, async () => 1);
        await settle();
        expect(runs).toBe(3);
        r.refresh();
        await settle();
        expect(runs).toBe(5);
        mode = "sync";
        r.refresh();
        expect(runs).toBe(5);
    });

    /** README 422: a hydrated (DEFER) resource shows the seed to a waiting spawn at once; the first refresh runs it again. */
    test("a hydrated resource: a spawn gets the seed at once, then the first refresh's value", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(["ssr"], fn, DEFER);
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                got.push(await c.suspend(r));
            });
        });
        await settle();
        expect(got).toEqual([["ssr"]]);
        r.refresh();
        loads[0].resolve(["fresh"]);
        await settle();
        expect(got).toEqual([["ssr"], ["fresh"]]);
    });
});

describe("more app flows", () => {
    /** README 422 and 436: a list that depends on another resource reloads when it has loaded; the first load, made before, is replaced. */
    test("dependent resources: posts reload once the user has loaded, and read the user's value", async () => {
        const userLoads = manualLoader();
        const asked = [];
        const postLoads = [];
        const user = resource(null, userLoads.fn);
        const posts = resource([], () => {
            asked.push(user.get());
            const d = deferred();
            postLoads.push(d);
            return d.promise;
        }, DEFER);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                if (!c.pending(user) && c.val(user) !== null) {
                    posts.refresh();
                }
            });
            c.effect((c) => {
                seen.push([c.val(user), c.val(posts).join(","), c.pending(posts)]);
            });
        });
        userLoads.loads[0].resolve("ann");
        await settle();
        postLoads[0].resolve(["p1"]);
        await settle();
        expect(asked).toEqual(["ann"]);
        /** The refresh made from a sibling effect is queued (internal.js 1776), so the reader runs once before it starts. */
        expect(seen).toEqual([[null, "", false], ["ann", "", false], ["ann", "", true], ["ann", "p1", false]]);
    });

    /** README 432 and 400: a save's continuation that refreshes a second resource; both end settled, neither stuck loading. */
    test("adding a todo refreshes the count resource when the save is done", async () => {
        const api = fakeApi();
        const counts = [];
        const todos = resource([]);
        const count = resource(0, () => {
            const d = deferred();
            counts.push(d);
            return d.promise;
        }, DEFER);
        todos.set((l) => [...l, "a"], async (c) => {
            await c.suspend(api.call(() => void 0));
            count.refresh();
        });
        api.answer();
        await settle();
        expect(count.is(LOADING)).toBe(true);
        counts[0].resolve(1);
        await settle();
        expect([todos.get(), todos.is(LOADING), count.get(), count.is(LOADING)]).toEqual([["a"], false, 1, false]);
    });

    /** README 432: an older save that fails after a newer load settled changes nothing, and reports nothing. */
    test("a save that fails after a refresh replaced it and settled: no error, the load's value stays", async () => {
        const api = fakeApi();
        const { loads, fn } = manualLoader();
        const r = resource(0, fn, DEFER);
        r.set(1, async (c) => await c.suspend(api.call(() => 1)));
        r.refresh();
        loads[0].resolve(7);
        await settle();
        api.fail();
        await settle();
        expect([r.get(), r.is(ERROR), r.is(LOADING)]).toEqual([7, false, false]);
    });

    /** internal.d.ts 196 (r.set(fn) is a save) and README 440: an event handler between steps reads is(LOADING) untracked. */
    test("is(LOADING) read from an event handler: true while saving, false once settled", async () => {
        const api = fakeApi();
        const r = resource(0);
        const states = [r.is(LOADING)];
        r.set(1, async (c) => await c.suspend(api.call(() => 1)));
        states.push(r.is(LOADING));
        await settle();
        states.push(r.is(LOADING));
        api.answer();
        await settle();
        states.push(r.is(LOADING));
        expect(states).toEqual([false, true, true, false]);
    });

    /**
     * UNSURE: a stream loader that awaits c.suspend() between yields never runs its `finally`
     * when a refresh replaces it: the guarded await never resumes (README 1366, "A dropped
     * continuation never runs"), so the generator stays parked and return() is never called.
     * The controller is aborted, as internal.d.ts 407 promises. A live socket in a generator is
     * ordinary code: should the README say that a stream loader must close on the controller's
     * abort, not in `finally`? (This test documents the current behaviour.)
     */
    test("a generator loader awaiting c.suspend() between yields: on refresh its controller aborts, its finally never runs", async () => {
        const log = [];
        const gates = [];
        let n = 0;
        const r = resource(0, async function* (c) {
            const id = ++n;
            c.controller().signal.addEventListener("abort", () => log.push("abort " + id));
            try {
                while (true) {
                    const d = deferred();
                    gates.push(d);
                    yield await c.suspend(d.promise);
                }
            } finally {
                log.push("finally " + id);
            }
        });
        await settle();
        gates[0].resolve(1);
        await settle();
        r.refresh();
        await settle();
        gates[1].resolve(2);
        await settle();
        expect(log).toEqual(["abort 1"]);
        expect(r.get()).toBe(1);
    });
});

describe("random ordinary sequences end in a consistent state", () => {
    function rng(seed) {
        return () => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            return seed / 0x7fffffff;
        };
    }

    /**
     * README 430-440 together: whatever the order of loads (sync, promise, callback, stream),
     * saves (async, failing, sync, throwing, save-only), plain and contextual writes and
     * refreshes, once everything has answered: not loading, an effect shows the final state,
     * a waiting spawn and a task have the final value, and nothing reached the root's handler.
     */
    for (let seed = 1; seed <= 40; seed++) {
        test(`seed ${seed}`, async () => {
            const R = rng(seed);
            const pick = (n) => Math.floor(R() * n);
            const open = [];
            let counter = 100;
            const r = resource(0, (c) => {
                const k = pick(4);
                if (k === 0) {
                    return ++counter;
                }
                if (k === 1) {
                    const d = deferred();
                    const v = ++counter;
                    open.push(() => (R() < 0.2 ? d.reject("L") : d.resolve(v)));
                    return c.suspend(d.promise);
                }
                if (k === 2) {
                    const s = liveStream();
                    let n = pick(3) + 1;
                    const step = () => {
                        if (n-- > 0) {
                            s.push(R() < 0.3 ? counter : ++counter);
                            open.push(step);
                        } else {
                            s.end();
                        }
                    };
                    open.push(step);
                    return s;
                }
                c.suspend((res) => {
                    open.push(() => res(++counter));
                });
            });
            const trigger = signal(0);
            let write = null;
            const seen = [];
            const spawned = [];
            const errors = [];
            let task;
            root((c) => {
                c.recover((e) => {
                    errors.push(e);
                });
                c.effect((c) => {
                    if (c.val(trigger) > 0) {
                        write(c);
                    }
                });
                const dbl = c.compute((c) => (c.rejected(r) !== null ? "E" : c.val(r) * 2));
                c.effect((c) => {
                    seen.push(c.rejected(r) !== null ? "E" : c.val(dbl) / 2);
                });
                c.spawn(async (c) => {
                    c.recover(() => {
                        spawned.push("E");
                    });
                    spawned.push(await c.suspend(r));
                });
                task = c.task(async (c) => (await c.suspend(r)) + 0.5);
                c.effect((c) => {
                    c.rejected(task);
                });
            });
            for (let i = 0; i < 25; i++) {
                const k = pick(12);
                if (k === 0) {
                    r.set(++counter);
                } else if (k === 1) {
                    const d = deferred();
                    open.push(() => (R() < 0.3 ? d.reject("S") : d.resolve(R() < 0.5 ? void 0 : ++counter)));
                    r.set(++counter, () => d.promise);
                } else if (k === 2) {
                    const d = deferred();
                    open.push(() => d.resolve(++counter));
                    r.set(() => d.promise);
                } else if (k === 3) {
                    r.refresh();
                } else if (k === 4) {
                    const v = ++counter;
                    const again = R() < 0.5;
                    batch(() => {
                        r.set(v);
                        if (again) {
                            r.refresh();
                        }
                    });
                } else if (k === 5) {
                    const fail = R() < 0.3;
                    r.set(++counter, () => {
                        if (fail) {
                            throw "T";
                        }
                        return ++counter;
                    });
                } else if (k === 6) {
                    const v = R() < 0.3 ? r.get() : ++counter;
                    write = (c) => c.set(r, v);
                    c.set(trigger, trigger.get() + 1);
                } else if (k === 7) {
                    const d = deferred();
                    open.push(() => (R() < 0.3 ? d.reject("S") : d.resolve(++counter)));
                    const v = ++counter;
                    write = (c) => c.set(r, v, () => d.promise);
                    c.set(trigger, trigger.get() + 1);
                } else if (open.length > 0) {
                    open.splice(pick(open.length), 1)[0]();
                    await settle();
                }
            }
            for (let j = 0; j < 200 && open.length > 0; j++) {
                open.shift()();
                await settle();
            }
            await settle();
            const loadFailed = r.is(ERROR) && r.get() instanceof Object && "type" in r.get();
            const value = loadFailed ? "E" : r.get();
            expect(r.is(LOADING)).toBe(false);
            expect(seen[seen.length - 1]).toBe(r.is(ERROR) ? "E" : value);
            expect(spawned[spawned.length - 1]).toBe(value);
            task.get();
            await settle();
            if (loadFailed) {
                expect(task.is(ERROR)).toBe(true);
            } else {
                expect(task.get()).toBe(value + 0.5);
            }
            expect(errors).toEqual([]);
        });
    }
});

import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER } from "#anod";

const tick = () => Promise.resolve();
const settle = async () => {
    for (let i = 0; i < 10; i++) {
        await tick();
    }
};

describe("resource", () => {
    describe("basic", () => {
        test("creates with correct initial value", () => {
            const r = resource(42);
            expect(r.get()).toBe(42);
        });

        test("sync set works identically to signal", () => {
            const r = resource(1);
            r.set(2);
            expect(r.get()).toBe(2);
        });

        test("sync set with function returning sync value", () => {
            const r = resource(10);
            r.set((c, current) => current + 5);
            expect(r.get()).toBe(15);
        });

        test("initial loading and error are false", () => {
            const r = resource(0);
            expect(r.is(LOADING)).toBe(false);
            expect(r.is(ERROR)).toBe(false);
        });

        test("notifies subscribers on sync set", () => {
            /** Changed 2026-11-23 (snapshot): a root fn is a run, so the writes are made after it returns. */
            const r = resource(0);
            let seen = [];
            root((c) => {
                c.effect(r, (val) => { seen.push(val); });
            });
            r.set(1);
            r.set(2);
            expect(seen).toEqual([0, 1, 2]);
        });
    });

    describe("async set", () => {
        test("writes optimistic value immediately", async () => {
            const r = resource(0);
            r.set(42, async (c, prev) => {
                return await c.suspend(Promise.resolve(prev));
            });
            expect(r.get()).toBe(42);
        });

        test("subscribers see optimistic value before settle", async () => {
            let seen = [];
            root((c) => {
                const r = resource("old");
                c.effect(r, (val) => { seen.push(val); });
                r.set("optimistic", async (c, prev) => {
                    return await c.suspend(
                        new Promise((resolve) => setTimeout(() => resolve("server"), 10))
                    );
                });
            });
            expect(seen).toEqual(["old", "optimistic"]);
        });

        test("loading is true while async pending", async () => {
            const r = resource(0);
            r.set(1, async (c, prev) => {
                return await c.suspend(Promise.resolve(prev));
            });
            expect(r.is(LOADING)).toBe(true);
            await settle();
            expect(r.is(LOADING)).toBe(false);
        });

        test("settled value replaces optimistic if different", async () => {
            const r = resource(0);
            r.set(100, async (c, prev) => {
                return await c.suspend(Promise.resolve(50));
            });
            expect(r.get()).toBe(100);
            await settle();
            expect(r.get()).toBe(50);
        });

        test("settled value same as optimistic — still notifies (loading changed)", async () => {
            let notifyCount = 0;
            root((c) => {
                const r = resource(0);
                c.effect(r, () => { notifyCount++; });
                notifyCount = 0;
                r.set(42, async (c, prev) => {
                    return await c.suspend(Promise.resolve(42));
                });
            });
            /** Optimistic write notifies once. Changed 2026-11-23
             *  (snapshot): a root fn is a run, so it lands when the fn returns. */
            expect(notifyCount).toBe(1);
            await settle();
            /** Settle notifies again — loading transitioned to false,
             *  subscribers checking .is(LOADING) need to see the change. */
            expect(notifyCount).toBe(2);
        });

        test("asyncFn receives context and optimistic value", async () => {
            let received = null;
            const r = resource("initial");
            r.set("updated", async (c, prev) => {
                received = prev;
                return await c.suspend(Promise.resolve(prev));
            });
            expect(received).toBe("updated");
        });

        test("asyncFn with updater receives resolved value", async () => {
            let received = null;
            const r = resource(10);
            r.set((prev) => prev + 5, async (c, prev) => {
                received = prev;
                return await c.suspend(Promise.resolve(prev));
            });
            expect(r.get()).toBe(15);
            expect(received).toBe(15);
        });
    });

    describe("error", () => {
        test("rejection sets error flag", async () => {
            const r = resource(0);
            r.set(1, async (c, prev) => {
                return await c.suspend(Promise.reject(new Error("fail")));
            });
            await settle();
            expect(r.is(ERROR)).toBe(true);
            expect(r.is(LOADING)).toBe(false);
        });

        test("a failed save reverts the value; the error POJO is read with c.rejected()", async () => {
            const r = resource(0);
            r.set(1, async (c, prev) => {
                return await c.suspend(Promise.reject(new Error("boom")));
            });
            await settle();
            expect(r.get()).toBe(0);
            let err;
            c.effect((c) => { err = c.rejected(r); });
            expect(err.type).toBe(2);
            expect(err.error.message).toBe("boom");
        });

        test("sync throw in asyncFn reverts and sets error", () => {
            const r = resource(0);
            r.set(1, (c, prev) => {
                throw new Error("sync fail");
            });
            expect(r.is(ERROR)).toBe(true);
            expect(r.get()).toBe(0);
            let err;
            c.effect((c) => { err = c.rejected(r); });
            expect(err.error.message).toBe("sync fail");
        });

        test("error cleared on next successful set", async () => {
            const r = resource(0);
            r.set(1, async (c, prev) => {
                return await c.suspend(Promise.reject(new Error("fail")));
            });
            await settle();
            expect(r.is(ERROR)).toBe(true);

            r.set(2, async (c, prev) => {
                return await c.suspend(Promise.resolve(prev));
            });
            await settle();
            expect(r.is(ERROR)).toBe(false);
            expect(r.get()).toBe(2);
        });
    });

    describe("last-write-wins", () => {
        test("rapid sets — only last settles", async () => {
            let settled = [];
            const r = resource(0);
            r.set(1, async (c, prev) => {
                let val = await c.suspend(
                    new Promise((resolve) => setTimeout(() => resolve(prev), 10))
                );
                settled.push(val);
                return val;
            });
            r.set(2, async (c, prev) => {
                let val = await c.suspend(
                    new Promise((resolve) => setTimeout(() => resolve(prev), 10))
                );
                settled.push(val);
                return val;
            });
            r.set(3, async (c, prev) => {
                let val = await c.suspend(
                    new Promise((resolve) => setTimeout(() => resolve(prev), 10))
                );
                settled.push(val);
                return val;
            });
            expect(r.get()).toBe(3);
            await new Promise((resolve) => setTimeout(resolve, 50));
            /** Every save runs to completion; only the last sets the value. */
            expect(settled).toEqual([1, 2, 3]);
            expect(r.get()).toBe(3);
        });

        test("stale promise resolve is discarded", async () => {
            let resolveFirst;
            const r = resource(0);
            r.set(1, async (c, prev) => {
                return await c.suspend(new Promise((resolve) => { resolveFirst = resolve; }));
            });
            expect(r.is(LOADING)).toBe(true);

            r.set(2, async (c, prev) => {
                return await c.suspend(Promise.resolve(prev));
            });
            await settle();
            expect(r.get()).toBe(2);
            expect(r.is(LOADING)).toBe(false);

            resolveFirst(999);
            await settle();
            expect(r.get()).toBe(2);
        });
    });

    describe("suspend and controller", () => {
        test("c.suspend(promise) works inside asyncFn", async () => {
            const r = resource(0);
            r.set(1, async (c, prev) => {
                let data = await c.suspend(Promise.resolve({ value: prev * 10 }));
                return data.value;
            });
            await settle();
            expect(r.get()).toBe(10);
        });

        test("callback suspend works", async () => {
            const r = resource(0);
            r.set(1, (c, prev) => {
                c.suspend((resolve, reject) => {
                    setTimeout(() => resolve(prev * 100), 10);
                });
            });
            expect(r.is(LOADING)).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(r.is(LOADING)).toBe(false);
            expect(r.get()).toBe(100);
        });
    });

    describe("refresh (single asyncFn, no optimistic)", () => {
        test("set(asyncFn) keeps current value, enters loading", async () => {
            const r = resource("stale");
            r.set(async (c, current) => {
                return await c.suspend(Promise.resolve("fresh"));
            });
            expect(r.get()).toBe("stale");
            expect(r.is(LOADING)).toBe(true);
            await settle();
            expect(r.get()).toBe("fresh");
            expect(r.is(LOADING)).toBe(false);
        });

        test("set(asyncFn) receives current value as second arg", async () => {
            let received = null;
            const r = resource(42);
            r.set(async (c, current) => {
                received = current;
                return await c.suspend(Promise.resolve(current));
            });
            expect(received).toBe(42);
        });

        test("set(asyncFn) in batch defers to drain", async () => {
            const r = resource(0);
            let asyncRan = false;
            batch(() => {
                r.set(async (c, current) => {
                    asyncRan = true;
                    return await c.suspend(Promise.resolve(99));
                });
                expect(asyncRan).toBe(false);
            });
            expect(asyncRan).toBe(true);
            await settle();
            expect(r.get()).toBe(99);
        });

        test("set(asyncFn) LWW with optimistic set", async () => {
            const r = resource("initial");
            r.set(async (c, current) => {
                return await c.suspend(
                    new Promise((resolve) => setTimeout(() => resolve("refreshed"), 20))
                );
            });
            expect(r.get()).toBe("initial");
            expect(r.is(LOADING)).toBe(true);

            /** Optimistic write cancels the refresh. */
            r.set("optimistic", async (c, optimistic) => {
                return await c.suspend(Promise.resolve(optimistic));
            });
            expect(r.get()).toBe("optimistic");

            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(r.get()).toBe("optimistic");
        });
    });

    describe("async writes in a batch", () => {
        test("queued updaters resolve prev correctly through the drain queue", async () => {
            let prevValues = [];
            const r = resource(0);
            batch(() => {
                r.set((prev) => prev + 1, async (c, prev) => {
                    prevValues.push(prev);
                    return await c.suspend(Promise.resolve(prev));
                });
                r.set((prev) => prev + 10, async (c, prev) => {
                    prevValues.push(prev);
                    return await c.suspend(Promise.resolve(prev));
                });
                r.set((prev) => prev + 100, async (c, prev) => {
                    prevValues.push(prev);
                    return await c.suspend(Promise.resolve(prev));
                });
                expect(r.get()).toBe(0);
            });
            /** Each updater sees the value AFTER previous updaters applied:
             *  0+1=1, 1+10=11, 11+100=111 */
            expect(r.get()).toBe(111);
            expect(prevValues).toEqual([1, 11, 111]);
        });
    });

    describe("integration: optimistic update patterns", () => {
        test("like button — hammer set, every save runs, the last sets the value", async () => {
            const likes = resource(0);
            let serverSaves = [];

            for (let i = 1; i <= 5; i++) {
                likes.set(i, async (c, prev) => {
                    let result = await c.suspend(
                        new Promise((resolve) => setTimeout(() => resolve(prev), 10))
                    );
                    serverSaves.push(result);
                    return result;
                });
            }
            expect(likes.get()).toBe(5);
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(serverSaves).toEqual([1, 2, 3, 4, 5]);
            expect(likes.get()).toBe(5);
        });

        test("server correction — settle overwrites optimistic", async () => {
            const price = resource(100);
            price.set(200, async (c, prev) => {
                let serverVal = Math.min(prev, 50);
                return await c.suspend(Promise.resolve(serverVal));
            });
            expect(price.get()).toBe(200);
            await settle();
            expect(price.get()).toBe(50);
        });

        test("server rejection — reverts to the server value, error flag set", async () => {
            const data = resource({ name: "alice" });
            data.set({ name: "bob" }, async (c, prev) => {
                return await c.suspend(Promise.reject(new Error("unauthorized")));
            });
            expect(data.get()).toEqual({ name: "bob" });
            await settle();
            expect(data.is(ERROR)).toBe(true);
            expect(data.get()).toEqual({ name: "alice" });
        });

        test("effect sees optimistic then settled", async () => {
            let seen = [];
            await new Promise((done) => {
                root((c) => {
                    const r = resource("initial");
                    c.effect(r, (val) => {
                        seen.push(typeof val === "string" ? val : "settled");
                    });
                    r.set("optimistic", async (c, prev) => {
                        return await c.suspend(Promise.resolve("confirmed"));
                    });
                    settle().then(() => {
                        expect(seen).toEqual(["initial", "optimistic", "confirmed"]);
                        done();
                    });
                });
            });
        });

        test("unchanged value but async still runs", async () => {
            let asyncRan = false;
            const r = resource(5);
            r.set(5, async (c, prev) => {
                asyncRan = true;
                return await c.suspend(Promise.resolve(prev));
            });
            expect(asyncRan).toBe(true);
        });

        test("resource in batch context", () => {
            const r = resource(0);
            let seen = [];
            root((c) => {
                c.effect(r, (val) => { seen.push(val); });
                batch(() => {
                    r.set(1);
                    r.set(2);
                    r.set(3);
                });
            });
            expect(seen).toEqual([0, 3]);
        });
    });

    describe("c.suspend(resource) from spawn/task", () => {
        test("spawn awaits a loading resource and receives value on settle", async () => {
            await new Promise((done) => {
                root((c) => {
                    const r = resource(0);
                    c.spawn(async (c) => {
                        let val = await c.suspend(r);
                        expect(val).toBe(42);
                        done();
                    });
                    r.set(42, async (c, optimistic) => {
                        return await c.suspend(Promise.resolve(optimistic));
                    });
                });
            });
        });

        test("spawn awaits a settled resource and gets value immediately", async () => {
            await new Promise((done) => {
                root((c) => {
                    const r = resource(99);
                    c.spawn(async (c) => {
                        let val = await c.suspend(r);
                        expect(val).toBe(99);
                        done();
                    });
                });
            });
        });

        test("spawn awaits resource, resource re-settles, spawn gets latest", async () => {
            await new Promise((done) => {
                root((c) => {
                    const r = resource("initial");
                    let seen = [];
                    c.spawn(async (c) => {
                        let val = await c.suspend(r);
                        seen.push(val);
                        if (val === "final") {
                            expect(seen).toEqual(["initial", "final"]);
                            done();
                        }
                    });
                    settle().then(() => {
                        r.set("final", async (c, optimistic) => {
                            return await c.suspend(Promise.resolve(optimistic));
                        });
                    });
                });
            });
        });

        test("spawn awaits loading resource that settles later", async () => {
            await new Promise((done) => {
                root((c) => {
                    let resolveResource;
                    const r = resource("old");
                    r.set("pending", async (c, optimistic) => {
                        return await c.suspend(
                            new Promise((resolve) => { resolveResource = resolve; })
                        );
                    });

                    c.spawn(async (c) => {
                        let val = await c.suspend(r);
                        expect(val).toBe("settled");
                        done();
                    });

                    setTimeout(() => {
                        resolveResource("settled");
                    }, 20);
                });
            });
        });

        test("c.pending(resource) returns loading state from effect", async () => {
            let isLoading = false;
            root((c) => {
                const r = resource(0);
                r.set(1, async (c, prev) => {
                    return await c.suspend(
                        new Promise((resolve) => setTimeout(() => resolve(prev), 50))
                    );
                });
                c.effect((c) => {
                    isLoading = c.pending(r);
                    c.val(r);
                });
            });
            /** Changed 2026-11-23 (snapshot): a root fn is a run, so the
             *  save starts when the fn returns, and the effect sees it then. */
            expect(isLoading).toBe(true);
        });

        test("a settle to an equal value still notifies: loading ended", async () => {
            let notifyCount = 0;
            const r = resource({ id: 1, name: "alice" });
            root((c) => {
                c.effect(r, () => { notifyCount++; });
                notifyCount = 0;
                r.set({ id: 1, name: "alice" }, async (c, optimistic) => {
                    return await c.suspend(Promise.resolve(optimistic));
                });
            });
            /** The optimistic write is a new object, and starts loading. */
            expect(notifyCount).toBe(1);
            await settle();
            expect(notifyCount).toBe(2);
        });

        test("task awaits a loading resource", async () => {
            await new Promise((done) => {
                root((c) => {
                    const r = resource(0);
                    r.set(42, async (c, optimistic) => {
                        return await c.suspend(
                            new Promise((resolve) => setTimeout(() => resolve(optimistic), 10))
                        );
                    });

                    const derived = c.task(async (c) => {
                        let val = await c.suspend(r);
                        return val * 2;
                    });

                    c.spawn(async (c) => {
                        let val = await c.suspend(derived);
                        expect(val).toBe(84);
                        done();
                    });
                });
            });
        });
    });
});

/** A promise settled from outside, to script the order requests answer in. */
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** Records [value, loading] each time an effect reading r runs. */
function watch(r) {
    const seen = [];
    c.effect((c) => {
        seen.push([c.val(r), c.pending(r)]);
    });
    return seen;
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

describe("resource readers", () => {
    test("a save-only: readers see the current value loading, then the answer", async () => {
        const r = resource(4);
        const seen = watch(r);
        const d = deferred();
        let prev;
        r.set((c, cur) => {
            prev = cur;
            return d.promise;
        });
        expect(prev).toBe(4);
        expect(r.get()).toBe(4);
        d.resolve(5);
        await settle();
        expect(seen).toEqual([[4, false], [4, true], [5, false]]);
    });

    test("a reader of c.pending(r) alone runs at each start and end, not for an unchanged idle write", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn);
        const spins = [];
        c.effect((c) => {
            spins.push(c.pending(r));
        });
        loads[0].resolve(1);
        await settle();
        r.set(1);
        r.refresh();
        loads[1].resolve(2);
        await settle();
        expect(spins).toEqual([true, false, true, false]);
    });

    test("c.pending() with no argument sees a resource the reader read saving", async () => {
        const r = resource(0);
        const seen = [];
        c.effect((c) => {
            c.val(r);
            seen.push(c.pending());
        });
        const d = deferred();
        r.set(1, () => d.promise);
        d.resolve();
        await settle();
        expect(seen).toEqual([false, true, false]);
    });

    test("r.is(LOADING) read untracked in a reader run by the loading start is true", () => {
        const r = resource(0, () => new Promise(() => {}), DEFER);
        const seen = [];
        c.effect((c) => {
            c.val(r);
            seen.push(r.is(LOADING));
        });
        r.refresh();
        expect(seen).toEqual([false, true]);
    });

    test("a reader of c.rejected(r) alone runs when a failed save or a failed load is replaced", async () => {
        const r = resource(0);
        const seen = [];
        c.effect((c) => {
            seen.push(c.rejected(r) === null ? "ok" : "err");
        });
        r.set(1, () => {
            throw new Error("x");
        });
        r.set(0);
        expect(seen).toEqual(["ok", "err", "ok"]);
        const ds = [deferred(), deferred()];
        let n = 0;
        const l = resource(0, () => ds[n++].promise);
        const loads = [];
        c.effect((c) => {
            loads.push(c.rejected(l) !== null);
        });
        ds[0].reject(new Error("x"));
        await settle();
        l.refresh();
        ds[1].resolve(1);
        await settle();
        expect(loads).toEqual([false, true, false, false]);
    });

    test("a compute chain over a resource reads the fallback after a failed save, without throwing", async () => {
        const r = resource(1);
        const d = deferred();
        const doubled = c.compute((c) => c.val(r) * 2);
        const label = c.compute((c) => "v=" + c.val(doubled));
        const seen = [];
        c.effect((c) => {
            seen.push(c.val(label));
        });
        r.set(5, () => d.promise);
        d.reject(new Error("x"));
        await settle();
        expect(seen).toEqual(["v=2", "v=10", "v=2"]);
        expect(doubled.is(ERROR)).toBe(false);
    });

    test("a compute that maps a resource to an unchanged value keeps the loading start from its readers", async () => {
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

    test("an effect reading the resource, a count compute and a busy compute never sees them disagree", async () => {
        let s = null;
        const { loads, fn } = manualLoader();
        const r = resource([], (c, prev) => {
            if (loads.length === 2 && s === null) {
                s = (async function* () {
                    yield ["s"];
                    yield ["s", "t"];
                })();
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
        await settle();
        r.set(["p"]);
        batch(() => {
            r.set(["q"]);
            r.set((c, cur) => [...cur, "r"]);
        });
        expect(glitches).toEqual([]);
        expect(frames).toEqual(["…", "a", "ab…", "xy", "xy…", "s", "st", "p", "qr"]);
    });

    test("a page that waits for two resources with c.pending([a, b]) shows loading until both have loaded", async () => {
        const users = manualLoader();
        const posts = manualLoader();
        const u = resource([], users.fn);
        const p = resource([], posts.fn);
        const frames = [];
        c.effect((c) => {
            if (c.pending([u, p])) {
                frames.push("loading");
                return;
            }
            frames.push(c.val(u).length + "/" + c.val(p).length);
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

    test("a sync save that confirms its optimistic value runs readers once; an equal one runs none", () => {
        const r = resource(0);
        let runs = 0;
        c.effect((c) => {
            c.val(r);
            runs++;
        });
        r.set(1, (c, v) => v);
        expect(r.get()).toBe(1);
        expect(runs).toBe(2);
        const v = r.version();
        r.set(1, () => {});
        expect(runs).toBe(2);
        expect(r.version()).toBe(v + 1);
        expect(r.is(LOADING)).toBe(false);
    });

    test("r.notify() runs the readers without changing loading or error", () => {
        const r = resource(0);
        r.set(1, () => {
            throw new Error("x");
        });
        let runs = 0;
        c.effect((c) => {
            c.val(r);
            runs++;
        });
        r.notify();
        expect(runs).toBe(2);
        expect(r.is(ERROR)).toBe(true);
    });

    test("after a failed save, a plain write clears the error, even an equal one, at idle or in a batch", () => {
        for (const batched of [false, true]) {
            const r = resource(0);
            r.set(1, () => {
                throw new Error("x");
            });
            const seen = [];
            c.effect((c) => {
                seen.push(c.rejected(r) !== null);
            });
            let changed;
            if (batched) {
                batch(() => {
                    changed = r.set(0);
                });
            } else {
                changed = r.set(0);
            }
            expect([batched, seen, r.is(ERROR)]).toEqual([batched, [true, false], false]);
            if (!batched) {
                expect(changed).toBe(true);
            }
        }
    });

    test("after a failed save, the next updater and save-only start from the value it fell back to", async () => {
        const r = resource(["a"]);
        const add = (t) => r.set((l) => [...l, t], async (c) => {
            await c.suspend(Promise.reject(new Error("offline")));
        });
        add("b");
        await settle();
        expect(r.get()).toEqual(["a"]);
        r.set((l) => [...l, "c"], () => {});
        expect(r.get()).toEqual(["a", "c"]);
        expect(r.is(ERROR)).toBe(false);
        const n = resource(0);
        n.set(1, () => {
            throw "no";
        });
        let current;
        n.set((c, cur) => {
            current = cur;
            return cur + 1;
        });
        expect(current).toBe(0);
        expect(n.get()).toBe(1);
    });

    test("a reader disposed while the resource loads never runs again; a reader elsewhere does", async () => {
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
        r.set(["b"]);
        expect(pageRuns).toBe(1);
        expect(otherRuns).toBe(3);
    });
});

describe("bound readers of a resource", () => {
    test("a bound compute over a resource whose load fails holds the Defect, and recovers on a plain write", () => {
        const r = resource(0, () => {
            throw new Error("x");
        });
        const comp = c.compute(r, (v) => v + 1);
        expect(comp.is(ERROR)).toBe(true);
        r.set(4);
        expect(comp.get()).toBe(5);
        expect(comp.is(ERROR)).toBe(false);
    });

    test("a bound effect over a resource whose load fails goes to its owner's recover", async () => {
        const d = deferred();
        const r = resource(0, () => d.promise);
        const errs = [];
        root((rt) => {
            rt.recover((e) => {
                errs.push(e.error.message);
                return true;
            });
            rt.effect(r, () => {});
        });
        d.reject(new Error("x"));
        await settle();
        expect(errs).toEqual(["x"]);
    });

    test("an action over a resource sees the optimistic value loading, then the confirmed one", async () => {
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
});

describe("resource writes in a batch", () => {
    test("two saves in one batch: readers run once after it, and the second is the newest", async () => {
        const r = resource(0);
        const seen = watch(r);
        const a = deferred();
        const b = deferred();
        batch(() => {
            r.set(1, () => a.promise);
            r.set(2, () => b.promise);
        });
        expect(seen).toEqual([[0, false], [2, true]]);
        b.resolve(20);
        await settle();
        a.resolve(10);
        await settle();
        expect(r.get()).toBe(20);
    });

    test("save, plain write, save in one batch: the first save's fn runs, only the last is current", async () => {
        const a = deferred();
        const b = deferred();
        let called = 0;
        const r = resource(0);
        batch(() => {
            r.set(1, () => {
                called++;
                return a.promise;
            });
            r.set(5);
            r.set(6, () => b.promise);
            expect(r.get()).toBe(0);
        });
        expect(called).toBe(1);
        expect(r.get()).toBe(6);
        expect(r.is(LOADING)).toBe(true);
        a.resolve(100);
        await settle();
        expect(r.get()).toBe(6);
        b.reject(new Error("x"));
        await settle();
        expect(r.get()).toBe(5);
        expect(r.is(ERROR)).toBe(true);
    });

    test("save, plain write, refresh in one batch: loading for the refresh only", async () => {
        const sv = deferred();
        const ld = deferred();
        let n = 0;
        const r = resource(0, () => (n++ === 0 ? 0 : ld.promise));
        const seen = watch(r);
        batch(() => {
            r.set(1, () => sv.promise);
            r.set(2);
            r.refresh();
        });
        expect(seen).toEqual([[0, false], [2, true]]);
        sv.resolve(10);
        await settle();
        expect(r.get()).toBe(2);
        expect(r.is(LOADING)).toBe(true);
        ld.resolve(3);
        await settle();
        expect(r.get()).toBe(3);
        expect(seen[seen.length - 1]).toEqual([3, false]);
    });

    test("a refresh, then a plain write or a save, in one batch: the loader runs, is aborted, and its answer dropped", async () => {
        for (const then of ["write", "save"]) {
            const loads = [];
            const r = resource(0, (c) => {
                const d = deferred();
                loads.push({ d, ctrl: c.controller() });
                return d.promise;
            }, DEFER);
            const seen = watch(r);
            const save = deferred();
            batch(() => {
                r.refresh();
                if (then === "write") {
                    r.set(3);
                } else {
                    r.set(3, () => save.promise);
                }
            });
            expect(loads.length).toBe(1);
            expect(loads[0].ctrl.signal.aborted).toBe(true);
            loads[0].d.resolve(99);
            await settle();
            expect([then, r.get()]).toEqual([then, 3]);
            if (then === "write") {
                expect(seen).toEqual([[0, false], [3, false]]);
            } else {
                save.resolve(4);
                await settle();
                expect(r.get()).toBe(4);
            }
        }
    });

    test("a save-only queued after a write sees it: a plain write's value, or an optimistic one whose save then loses", async () => {
        const r = resource(0);
        let prev;
        batch(() => {
            r.set(4);
            r.set((c, cur) => {
                prev = cur;
                return cur * 2;
            });
        });
        expect(prev).toBe(4);
        expect(r.get()).toBe(8);
        const o = resource(0);
        const a = deferred();
        const b = deferred();
        const prevs = [];
        batch(() => {
            o.set(1, () => a.promise);
            o.set((c, cur) => {
                prevs.push(cur);
                return b.promise;
            });
        });
        expect(prevs).toEqual([1]);
        b.resolve(5);
        await settle();
        expect(o.get()).toBe(5);
        a.resolve(7);
        await settle();
        expect(o.get()).toBe(5);
    });

    test("a refresh queued in a batch gets the value at its turn, not writes queued after it", () => {
        const prevs = [];
        const r = resource(0, (c, prev) => {
            prevs.push(prev);
        }, DEFER);
        batch(() => {
            r.set(1);
            r.refresh();
            r.set(2);
        });
        expect(prevs).toEqual([1]);
        expect(r.get()).toBe(2);
    });

    test("readers run once for loads and saves that start and settle within a batch, nested batches too", () => {
        let n = 0;
        const r = resource(0, () => n++);
        const seen = watch(r);
        batch(() => {
            r.refresh();
            r.refresh();
        });
        expect(seen).toEqual([[0, false], [2, false]]);
        batch(() => {
            r.set(5);
            batch(() => {
                r.set(6, () => 7);
            });
            expect(r.get()).toBe(2);
        });
        expect(seen).toEqual([[0, false], [2, false], [7, false]]);
    });

    test("a save that throws at once in a batch with a reader: one run, with the fallback and the error", () => {
        const r = resource(0);
        const seen = [];
        c.effect((c) => {
            seen.push([c.val(r), c.rejected(r) !== null, c.pending(r)]);
        });
        batch(() => {
            r.set(1, () => {
                throw new Error("x");
            });
        });
        expect(r.get()).toBe(0);
        expect(seen).toEqual([[0, false, false], [0, true, false]]);
    });

    test("a batch that throws after a save or a refresh still starts it", async () => {
        const r = resource(0);
        const d = deferred();
        let thrown = null;
        try {
            batch(() => {
                r.set(1, () => d.promise);
                throw new Error("batch failed");
            });
        } catch (err) {
            thrown = err;
        }
        expect(thrown.error.message).toBe("batch failed");
        expect(r.get()).toBe(1);
        expect(r.is(LOADING)).toBe(true);
        d.resolve(2);
        await settle();
        expect(r.get()).toBe(2);
        let n = 0;
        const l = resource(0, () => ++n, DEFER);
        expect(() => {
            batch(() => {
                l.refresh();
                throw new Error("x");
            });
        }).toThrow();
        expect(n).toBe(1);
        expect(l.get()).toBe(1);
    });

    test("a save's callback resolved in a batch before or after a plain write: the plain write wins", async () => {
        for (const order of ["before", "after"]) {
            const r = resource(0);
            let res;
            r.set(1, (c) => {
                c.suspend((resolve) => {
                    res = resolve;
                });
            });
            batch(() => {
                if (order === "before") {
                    res(10);
                }
                r.set(5);
                if (order === "after") {
                    res(10);
                }
            });
            expect([order, r.get(), r.is(LOADING)]).toEqual([order, 5, false]);
            r.set(6, async () => {
                throw "x";
            });
            await settle();
            expect([order, r.get()]).toEqual([order, 5]);
        }
    });
});

describe("resources created in a batch", () => {
    test("a resource made in a batch is loading at once, and flushes none of the batch's queued writes", () => {
        const s = signal(0);
        const runs = [];
        const seen = [];
        let loading;
        c.effect((c) => {
            runs.push(c.val(s));
        });
        batch(() => {
            c.set(s, 1);
            resource(0, () => 5);
            seen.push(s.get());
            c.set(s, 2);
            loading = resource(0, () => new Promise(() => {})).is(LOADING);
            seen.push(s.get());
            c.set(s, 3);
            const failed = resource(0, () => {
                throw "x";
            });
            expect(failed.is(ERROR)).toBe(true);
            seen.push(s.get());
        });
        expect(loading).toBe(true);
        expect(seen).toEqual([0, 0, 0]);
        expect(runs).toEqual([0, 3]);
    });

    test("a reader made in the batch sees a sync loader's value at once", () => {
        const other = signal(0);
        const seen = [];
        batch(() => {
            c.set(other, 1);
            const r = resource("seed", () => "loaded");
            root((c) => {
                c.effect((c) => {
                    seen.push([c.val(other), c.val(r), c.pending(r)]);
                });
            });
            c.set(other, 2);
        });
        expect(seen).toEqual([[0, "loaded", false], [2, "loaded", false]]);
    });
});

describe("resource writes made inside a run", () => {
    test("a plain write, a save and a refresh made inside an effect are queued until its run ends", async () => {
        const order = [];
        const r = resource(0, () => new Promise(() => {}));
        const l = resource(0, () => {
            order.push("load");
            return 1;
        }, DEFER);
        const go = signal(0);
        root((c) => {
            c.effect(go, (g) => {
                if (g) {
                    r.set(5);
                    order.push(["write", r.get(), r.is(LOADING)]);
                    r.set(6, async () => {
                        order.push("save");
                    });
                    l.refresh();
                    order.push("end");
                }
            });
        });
        c.set(go, 1);
        expect(order).toEqual([["write", 0, true], "end", "save", "load"]);
        await settle();
        expect(r.get()).toBe(6);
        expect(l.get()).toBe(1);
    });

    test("c.set(r, v) from an effect supersedes a load or a save in flight", async () => {
        for (const kind of ["load", "save"]) {
            const d = deferred();
            const r = kind === "load" ? resource(0, () => d.promise) : resource(0);
            if (kind === "save") {
                r.set(1, () => d.promise);
            }
            const s = signal(0);
            const other = [];
            root((rt) => {
                rt.effect((c) => {
                    const v = c.val(s);
                    if (v > 0) {
                        c.set(r, v * 10);
                    }
                });
                rt.effect((c) => {
                    other.push([c.val(r), c.pending(r)]);
                });
            });
            c.set(s, 2);
            expect([kind, r.get(), r.is(LOADING)]).toEqual([kind, 20, false]);
            expect(other[other.length - 1]).toEqual([20, false]);
            d.resolve(9);
            await settle();
            expect([kind, r.get()]).toEqual([kind, 20]);
        }
    });

    test("an updater given to c.set(r, ...) runs at drain time: it sees writes queued before it", () => {
        const r = resource(1);
        const go = signal(false);
        const prevs = [];
        c.effect((c) => {
            if (c.val(go)) {
                r.set(10);
                c.set(r, (p) => p + 1, (c, prev) => {
                    prevs.push(prev);
                });
                c.set(r, 20, () => new Promise(() => {}));
                c.set(r, (p) => p + 1);
            }
        });
        c.set(go, true);
        expect(prevs).toEqual([11]);
        expect(r.get()).toBe(21);
        expect(r.is(LOADING)).toBe(false);
    });

    test("two c.set(r, v, fn) from one effect run: both saves run, the second is newest", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const r = resource(0);
        const s = signal(0);
        c.effect((c) => {
            if (c.val(s) === 1) {
                c.set(r, 1, () => d1.promise);
                c.set(r, 2, () => d2.promise);
            }
        });
        c.set(s, 1);
        expect(r.get()).toBe(2);
        d2.resolve(20);
        await settle();
        expect(r.get()).toBe(20);
        d1.resolve(10);
        await settle();
        expect(r.get()).toBe(20);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a spawn writing c.set(r, v, fn) on each change: overlapping saves end on the newest", async () => {
        const s = signal(1);
        const r = resource(0);
        const ds = [];
        c.spawn((c) => {
            const v = c.val(s);
            c.set(r, v, () => {
                const d = deferred();
                ds.push(d);
                return d.promise;
            });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(ds.length).toBe(3);
        ds[2].resolve(30);
        ds[0].resolve(10);
        ds[1].reject(new Error("x"));
        await settle();
        expect(r.get()).toBe(30);
        expect(r.is(ERROR)).toBe(false);
        expect(r.is(LOADING)).toBe(false);
    });

    test("c.set(r, v, fn) after an await starts a save at once; a failure reverts", async () => {
        const r = resource(0);
        const d = deferred();
        c.spawn(async (c) => {
            await c.suspend(tick());
            c.set(r, 1, () => d.promise);
        });
        await settle();
        expect(r.get()).toBe(1);
        expect(r.is(LOADING)).toBe(true);
        d.reject(new Error("x"));
        await settle();
        expect(r.get()).toBe(0);
        expect(r.is(ERROR)).toBe(true);
    });

    test("a write in a save's fn waits until the save has started: r.set() at idle, and c.set() after an await", async () => {
        for (const how of ["r.set", "c.set"]) {
            const r = resource(0);
            const other = signal(0);
            const log = [];
            c.effect((c) => {
                log.push(["reader", c.val(other)]);
            });
            const fn = () => {
                c.set(other, 1);
                log.push(["fn returns"]);
                return new Promise(() => {});
            };
            if (how === "r.set") {
                r.set(1, fn);
            } else {
                c.spawn(async (c) => {
                    await c.suspend(tick());
                    c.set(r, 1, fn);
                });
                await settle();
            }
            expect([how, log]).toEqual([how, [["reader", 0], ["fn returns"], ["reader", 1]]]);
        }
    });

    test("a change made during a contextual write at idle reaches the writer, though its own write doesn't", async () => {
        const s = signal(0);
        const l = deferred();
        const r = resource(0, () => l.promise);
        c.spawn((c) => {
            c.suspend(r, (v) => {
                c.set(s, v);
            });
        });
        let ctx;
        const seen = [];
        c.effect((c) => {
            seen.push(c.val(s));
            ctx = c;
        });
        ctx.set(r, 7);
        await settle();
        expect(s.get()).toBe(7);
        expect(seen).toEqual([0, 7]);

        const s2 = signal(0);
        const r2 = resource(0);
        c.effect((c) => {
            if (c.val(r2) === 8) {
                c.set(s2, 1);
            }
        });
        const seen2 = [];
        c.effect((c) => {
            seen2.push(c.val(s2));
            ctx = c;
        });
        ctx.set(r2, 7, () => 8);
        expect(s2.get()).toBe(1);
        expect(seen2).toEqual([0, 1]);
    });

    test("c.set() from a node's context outside its run (an event handler) writes as r.set() would", async () => {
        let ctx;
        root((c) => {
            c.effect((c) => {
                ctx = c;
            });
        });
        const a = resource(1);
        ctx.set(a, (prev) => (typeof prev === "number" ? prev + 1 : "not a number"));
        expect(a.get()).toBe(2);
        expect(a.is(LOADING)).toBe(false);
        const load = deferred();
        const b = resource(0, () => load.promise);
        ctx.set(b, 4);
        expect(b.is(LOADING)).toBe(false);
        load.resolve(9);
        const save = deferred();
        const d = resource(0);
        ctx.set(d, 4, () => save.promise);
        expect(d.get()).toBe(4);
        expect(d.is(LOADING)).toBe(true);
        save.resolve(5);
        await settle();
        expect(b.get()).toBe(4);
        expect(d.get()).toBe(5);
        expect(d.is(LOADING)).toBe(false);
    });

    test("an effect that cancels a load by writing a cached value when it sees it loading", async () => {
        const { loads, fn } = manualLoader();
        const r = resource(0, fn, DEFER);
        const seen = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(r);
                const p = c.pending(r);
                seen.push([v, p]);
                if (p) {
                    c.set(r, 42);
                }
            });
        });
        r.refresh();
        expect(loads[0].signal.aborted).toBe(true);
        expect(r.get()).toBe(42);
        expect(r.is(LOADING)).toBe(false);
        loads[0].resolve(1);
        await settle();
        expect(r.get()).toBe(42);
        expect(seen.slice(0, 2)).toEqual([[0, false], [0, true]]);
    });

    test("a reader that starts a new save when the last one settles", async () => {
        const r = resource(0);
        const d1 = deferred();
        const d2 = deferred();
        let started = false;
        root((rt) => {
            rt.effect((c) => {
                const v = c.val(r);
                if (v === 1 && !c.pending(r) && !started) {
                    started = true;
                    r.set(2, () => d2.promise);
                }
            });
        });
        r.set(1, () => d1.promise);
        d1.resolve(1);
        await settle();
        expect(r.get()).toBe(2);
        expect(r.is(LOADING)).toBe(true);
        d2.resolve(3);
        await settle();
        expect(r.get()).toBe(3);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a reader that refreshes once when a load settles doesn't loop, and ends on the second load", async () => {
        const ds = [deferred(), deferred()];
        let n = 0;
        const r = resource(0, () => ds[n++].promise);
        let refreshed = false;
        c.effect((c) => {
            if (!c.pending(r) && !refreshed) {
                refreshed = true;
                r.refresh();
            }
        });
        ds[0].resolve(1);
        await settle();
        expect(n).toBe(2);
        ds[1].resolve(2);
        await settle();
        expect(r.get()).toBe(2);
        expect(r.is(LOADING)).toBe(false);
    });

    test("a write made in a cleanup, as on unmount, supersedes the load for readers elsewhere", async () => {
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
        expect(seen).toEqual([[[], true], [["reset"], false]]);
    });

    test("an effect that started a save is disposed: the save still lands, and its readers don't run", async () => {
        const r = resource(0);
        const d = deferred();
        let runs = 0;
        const rt = root((rt) => {
            rt.effect((c) => {
                c.set(r, 1, () => d.promise);
            });
            rt.effect((c) => {
                c.val(r);
                runs++;
            });
        });
        expect(r.get()).toBe(1);
        const before = runs;
        rt.dispose();
        d.resolve(7);
        await settle();
        expect(r.get()).toBe(7);
        expect(r.is(LOADING)).toBe(false);
        expect(runs).toBe(before);
    });
});

describe("resources created inside running nodes", () => {
    test("a loader runs at creation inside an effect too, as a task's fn does: the resource is loading at once", () => {
        const log = [];
        let loading;
        let taskLoading;
        root((c) => {
            c.effect((c) => {
                const r = resource(0, () => {
                    log.push("loader");
                    return deferred().promise;
                });
                const t = c.task(() => deferred().promise);
                log.push("fn end");
                loading = r.is(LOADING);
                taskLoading = t.is(LOADING);
            });
        });
        expect(log).toEqual(["loader", "fn end"]);
        expect(taskLoading).toBe(true);
        expect(loading).toBe(true);
    });

    test("an effect that creates a resource and reads it runs once until the load settles", () => {
        let runs = 0;
        root((c) => {
            c.effect((c) => {
                runs++;
                if (runs > 10) {
                    return;
                }
                const r = resource(0, () => deferred().promise);
                c.val(r);
            });
        });
        expect(runs).toBe(1);
    });

    test("a spawn or a task that creates a resource and awaits it gets the loaded value", async () => {
        const got = [];
        root((c) => {
            c.spawn(async (c) => {
                const r = resource(0, async () => {
                    await tick();
                    return 5;
                });
                got.push(await c.suspend(r));
            });
            c.spawn(async (c) => {
                await c.suspend(Promise.resolve());
                const r = resource(0, () => 6);
                got.push(await c.suspend(r));
            });
        });
        const id = signal(1);
        const made = [];
        let t;
        root((c) => {
            t = c.task(async (c) => {
                const i = c.val(id);
                const r = resource(0, (c) => {
                    c.suspend((res) => {
                        made.push(res);
                    });
                });
                return (await c.suspend(r)) + "@" + i;
            });
            c.effect((c) => {
                c.val(t);
            });
        });
        made[0]("A");
        await settle();
        expect(got.sort()).toEqual([5, 6]);
        expect(t.get()).toBe("A@1");
        c.set(id, 2);
        made[1]("B");
        await settle();
        expect(t.get()).toBe("B@2");
        expect(t.is(LOADING)).toBe(false);
    });

    test("a loader that fails is the resource's error, not its creator's", () => {
        let recovered = 0;
        let err;
        let cmp;
        root((c) => {
            c.recover(() => {
                recovered++;
            });
            c.effect((c) => {
                const r = resource(0, () => {
                    throw "load";
                });
                err = c.rejected(r);
            });
            cmp = c.compute(() => {
                const r = resource(0, () => {
                    throw "load";
                });
                return r.is(ERROR) ? "failed" : "ok";
            });
        });
        expect(recovered).toBe(0);
        expect(err.error).toBe("load");
        expect(cmp.get()).toBe("failed");
        expect(cmp.is(ERROR)).toBe(false);
    });

    test("a resource made in a compute pulled at idle loads before get() returns", () => {
        let r;
        const comp = c.compute(() => {
            r = resource(0, () => 4);
            return 1;
        });
        expect(comp.get()).toBe(1);
        expect(r.get()).toBe(4);
    });

    test("a resource made inside another resource's loader, or a save's fn, loads at once on its own", async () => {
        let inner;
        let saved;
        const d1 = deferred();
        const d2 = deferred();
        const d3 = deferred();
        const outer = resource(0, () => {
            inner = resource(0, () => d2.promise);
            return d1.promise;
        });
        const r = resource(0);
        r.set(1, () => {
            saved = resource(0, () => d3.promise);
            return 1;
        });
        expect([outer.is(LOADING), inner.is(LOADING), saved.is(LOADING)]).toEqual([true, true, true]);
        d2.resolve(2);
        d1.resolve(1);
        d3.resolve(3);
        await settle();
        expect([outer.get(), inner.get(), saved.get()]).toEqual([1, 2, 3]);
        expect([outer.is(LOADING), inner.is(LOADING), saved.is(LOADING)]).toEqual([false, false, false]);
    });

    test("in a root's fn, a plain write supersedes the load; a save-only runs after the load", async () => {
        const d = deferred();
        const s = deferred();
        let a;
        let b;
        root(() => {
            a = resource(0, () => d.promise);
            a.set(5);
            b = resource(0, () => 1);
            b.set(() => s.promise);
        });
        expect(a.get()).toBe(5);
        expect(a.is(LOADING)).toBe(false);
        expect(b.get()).toBe(1);
        expect(b.is(LOADING)).toBe(true);
        d.resolve(9);
        s.resolve(2);
        await settle();
        expect(a.get()).toBe(5);
        expect(b.get()).toBe(2);
    });

    test("resources are not owned: one made in a root keeps loading after it is disposed, and takes saves and refreshes", async () => {
        const d = deferred();
        let ctrl;
        let n = 0;
        let r;
        const app = root(() => {
            r = resource(0, (c) => {
                ctrl = c.controller();
                return n++ === 0 ? d.promise : n;
            });
        });
        app.dispose();
        expect(ctrl.signal.aborted).toBe(false);
        expect(r.is(LOADING)).toBe(true);
        d.resolve(7);
        await settle();
        expect(r.get()).toBe(7);
        r.refresh();
        expect(r.get()).toBe(2);
        r.set(5, async () => 6);
        await settle();
        expect(r.get()).toBe(6);
    });
});

describe("resource app flows", () => {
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
        expect(seen).toEqual([["", false], ["", true], ["a", false], ["a", true], ["b,c", false]]);
    });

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
        expect(seen).toEqual([[null, false], [null, true], ["two", false]]);
    });

    test("dependent resources: posts load once the user has loaded, and read the user's value", async () => {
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
        expect(seen).toEqual([[null, "", false], ["ann", "", false], ["ann", "", true], ["ann", "p1", false]]);
    });
});

describe("README examples", () => {
    test("the todos example logs the four documented lines", async () => {
        const lines = [];
        const save = (todos) => new Promise((r) => setTimeout(() => r(todos), 20));
        root((c) => {
            const todos = resource([]);
            function add(text) {
                todos.set([...todos.get(), { text, saved: false }], async (c, optimistic) => {
                    const saved = await c.suspend(save(optimistic));
                    return saved.map((t) => ({ ...t, saved: true }));
                });
            }
            c.effect(todos, (list) => {
                const items = list.map((t) => (t.saved ? "✓ " : "… ") + t.text);
                lines.push((items.join(", ") || "(empty)") + (todos.is(LOADING) ? " (saving)" : ""));
            });
            add("Write docs");
            setTimeout(() => add("Ship it"), 10);
        });
        await new Promise((r) => setTimeout(r, 60));
        expect(lines).toEqual([
            "(empty)",
            "… Write docs (saving)",
            "… Write docs, … Ship it (saving)",
            "✓ Write docs, ✓ Ship it"
        ]);
    });

    test("the resource example: load, add, a failed add, and a reload, with fetch and the controller's signal", async () => {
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
        reply(3, ["milk", "eggs", "tea"]);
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
});

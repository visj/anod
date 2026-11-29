import { describe, test, expect, msg, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * Async nodes in ordinary app code, with the network faked: searches
 * re-run on each keystroke, loading and error states, and the README's
 * examples.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};


/** A fake fetch: each call is a deferred, kept in `calls`, aborted with its signal. */
function fakeApi() {
    const calls: { arg: unknown; signal: AbortSignal | undefined; resolve: (value: unknown) => void; reject: (error: unknown) => void; aborted: boolean }[] = [];
    const api = function (arg: unknown, signal?: AbortSignal) {
        const d = deferred();
        const call = { arg, signal, resolve: d.resolve, reject: d.reject, aborted: false };
        if (signal) {
            signal.addEventListener("abort", () => {
                call.aborted = true;
            });
        }
        calls.push(call);
        return d.promise;
    };
    api.calls = calls;
    api.last = () => calls[calls.length - 1];
    return api;
}


describe("search as you type", () => {
    test("a spawn re-run on every keystroke renders only the last query's result, and aborts the others", async () => {
        /** README Spawn: "When a spawn re-runs, any in-flight async work from the previous run is silently dropped"; c.controller(): aborted on re-run. */
        const api = fakeApi();
        const query = c.signal("a");
        const rendered: unknown[] = [];
        let s!: Spawn;
        const r = c.root((r) => {
            s = r.spawn((c) => {
                const q = c.get(query);
                c.suspend(api(q, c.controller().signal), (res) => {
                    rendered.push(res);
                });
            });
        });
        c.set(query, "ab");
        c.set(query, "abc");
        expect(api.calls.map((x) => x.arg)).toEqual(["a", "ab", "abc"]);
        expect(api.calls.map((x) => x.aborted)).toEqual([true, true, false]);
        api.calls[2].resolve("R:abc");
        api.calls[0].resolve("R:a");
        api.calls[1].resolve("R:ab");
        await settle();
        expect(rendered).toEqual(["R:abc"]);
        expect(s.is(Status.Loading)).toBe(false);
        c.dispose(r);
    });

    test("a task derived from the query, shown with c.loading(), shows loading once per burst and only the last result", async () => {
        /** README Task: "Readers of a task run when it starts loading again ... A task that re-runs while it is still loading doesn't tell them twice." */
        const api = fakeApi();
        const query = c.signal("a");
        const log: string[] = [];
        let results!: Task<unknown>;
        const r = c.root((r) => {
            results = r.task(query, (q, c) => api(q, c.controller().signal), "none");
            r.effect((c) => {
                log.push(c.loading(results) ? "loading:" + c.get(results) : "show:" + c.get(results));
            });
        });
        api.last().resolve("R:a");
        await settle();
        expect(log).toEqual(["loading:none", "show:R:a"]);
        c.set(query, "ab");
        c.set(query, "abc");
        expect(log).toEqual(["loading:none", "show:R:a", "loading:R:a"]);
        api.calls[1].resolve("R:ab");
        await settle();
        expect(log).toEqual(["loading:none", "show:R:a", "loading:R:a"]);
        api.calls[2].resolve("R:abc");
        await settle();
        expect(log).toEqual(["loading:none", "show:R:a", "loading:R:a", "show:R:abc"]);
        expect(results.is(Status.Loading)).toBe(false);
        c.dispose(r);
    });
});

describe("loading and error state in the UI", () => {
    test("c.loading() and c.error() follow a task through settle, reload, fail, and recover", async () => {
        /** README "Async state checks": pending true while loading; rejected gives the error or null; a failed task keeps its failure while it reloads (src doc startedLoading). */
        const id = c.signal(1);
        const reqs: Deferred<unknown>[] = [];
        const log: string[] = [];
        const r = c.root((r) => {
            const user = r.task(id, (i, c) => {
                const d = deferred();
                reqs.push(d);
                return d.promise;
            });
            r.effect((c) => {
                if (c.loading(user)) {
                    log.push("loading");
                    return;
                }
                const err = c.error(user);
                log.push(err ? "error:" + msg(err) : "user:" + c.get(user));
            });
        });
        reqs[0].resolve("ada");
        await settle();
        c.set(id, 2);
        reqs[1].reject(new Error("404"));
        await settle();
        c.set(id, 3);
        reqs[2].resolve("bob");
        await settle();
        expect(log).toEqual(["loading", "user:ada", "loading", "error:404", "loading", "user:bob"]);
        c.dispose(r);
    });

    test("a reader of a failed task that reloads sees the old error and pending together, then the new value", async () => {
        /** src startedLoading: "A task that failed keeps its failure while it loads again ... c.error() returns it." */
        const id = c.signal(1);
        const reqs: Deferred<unknown>[] = [];
        const log: unknown[][] = [];
        const r = c.root((r) => {
            const user = r.task(id, (i, c) => {
                const d = deferred();
                reqs.push(d);
                return c.suspend(d.promise, (v) => v);
            });
            r.effect((c) => {
                log.push([c.loading(user), msg(c.error(user))]);
            });
        });
        reqs[0].reject(new Error("down"));
        await settle();
        c.set(id, 2);
        reqs[1].resolve("ok");
        await settle();
        expect(log).toEqual([[true, null], [false, "down"], [true, "down"], [false, null]]);
        c.dispose(r);
    });
});

describe("README examples", () => {
    test("the c.suspend() example: a plain .then finishes the replaced run, the step does not", async () => {
        /** README c.suspend(): output "await: data from /a", "await: data from /b", "suspend: data from /b". */
        const url = c.signal("/a");
        const loads: [string, Deferred<void>][] = [];
        const load = (u: string) => {
            const d = deferred<void>();
            loads.push([u, d]);
            return d.promise.then(() => "data from " + u);
        };
        const out: string[] = [];
        const r = c.root((r) => {
            r.spawn((c) => {
                load(c.get(url)).then((data) => {
                    out.push("await: " + data);
                });
            });
            r.spawn((c) => {
                c.suspend(load(c.get(url)), (data) => {
                    out.push("suspend: " + data);
                });
            });
        });
        c.set(url, "/b");
        for (const [, d] of loads) {
            d.resolve();
        }
        await settle();
        expect(out.filter((x) => x.startsWith("await")).sort()).toEqual(["await: data from /a", "await: data from /b"]);
        expect(out.filter((x) => x.startsWith("suspend"))).toEqual(["suspend: data from /b"]);
        c.dispose(r);
    });
    test("the order total example: two steps over promises settle with the total, and a changed order drops the old steps", async () => {
        /** README §4: "If order changes, the task re-runs, and the steps the old run hadn't reached are dropped." */
        const order = c.signal({ address: "Main St 1", coupon: "SPRING" });
        type Quote = { id: string; price: number };
        const shipping: [string, Deferred<Quote[]>][] = [];
        const getShipping = (address: string) => {
            const d = deferred<Quote[]>();
            shipping.push([address, d]);
            return d.promise;
        };
        let taxCalls = 0;
        const getTax = (..._: unknown[]) => {
            taxCalls++;
            return Promise.resolve(2);
        };
        const getDiscount = (..._: unknown[]) => Promise.resolve(1);
        let total!: Task<number>;
        const r = c.root((r) => {
            total = r.task((c) =>
                c.suspend(getShipping(c.get(order).address), (quotes) => {
                    const quote = quotes[0];
                    return c.suspend([getTax(quote.id), getDiscount(quote.id, c.get(order).coupon)], ([tax, discount]) => quote.price + tax - discount);
                })
            );
            r.effect((c) => {
                c.get(total);
            });
        });
        c.set(order, { address: "Elm St 2", coupon: "SPRING" });
        shipping[0][1].resolve([{ id: "q1", price: 10 }]);
        await settle();
        expect(taxCalls).toBe(0);
        shipping[1][1].resolve([{ id: "q2", price: 20 }]);
        await settle();
        expect(c.peek(total)).toBe(21);
        expect(taxCalls).toBe(1);
        c.dispose(r);
    });
    test("the WebSocket example: the child effect made in the open listener forwards messages until the url changes", () => {
        /** README §3: "If url changes, the spawn re-runs: the child effect is disposed, cleanup closes the old websocket, and the old resolve becomes stale". */
        const sockets: FakeSocket[] = [];
        class FakeSocket {
            url: string;
            sent: unknown[];
            closed: boolean;
            listeners: Record<string, (ev?: unknown) => void>;
            constructor(u: string) {
                this.url = u;
                this.sent = [];
                this.closed = false;
                this.listeners = {};
                sockets.push(this);
            }
            addEventListener(type: string, fn: (ev?: unknown) => void) {
                this.listeners[type] = fn;
            }
            send(m: unknown) {
                this.sent.push(m);
            }
            close() {
                this.closed = true;
            }
        }
        const url = c.signal("ws://a");
        const outgoing = c.signal("");
        let s!: Spawn;
        const r = c.root((r) => {
            s = r.spawn((c) => {
                const ws = new FakeSocket(c.get(url));
                c.cleanup(() => ws.close());
                c.suspend<void>((resolve, reject) => {
                    ws.addEventListener("open", () => {
                        c.effect(outgoing, (m) => ws.send(m), Mode.Lazy);
                        resolve();
                    });
                    ws.addEventListener("error", reject);
                });
            });
        });
        expect(s.is(Status.Loading)).toBe(true);
        sockets[0].listeners.open();
        expect(s.is(Status.Loading)).toBe(false);
        c.set(outgoing, "hello");
        c.set(url, "ws://b");
        expect(sockets[0].closed).toBe(true);
        c.set(outgoing, "lost");
        sockets[1].listeners.open();
        c.set(outgoing, "again");
        expect(sockets[0].sent).toEqual(["hello"]);
        expect(sockets[1].sent).toEqual(["again"]);
        c.dispose(r);
    });

    test("the shield example: the batch saves every item, and the update waits for it", async () => {
        /** README c.shield(true): "This update waits until the current batch finishes". */
        const saved: string[] = [];
        const pending: (() => void)[] = [];
        const saveToDb = (item: string) => {
            const d = deferred<void>();
            pending.push(() => {
                saved.push(item);
                d.resolve();
            });
            return d.promise;
        };
        const todoList = c.signal(["buy milk", "write docs"]);
        const log: string[] = [];
        const app = c.root((c) => {
            c.spawn((c) => {
                const items = c.get(todoList);
                c.shield(true);
                function save(i: number): void {
                    if (i === items.length) {
                        log.push("batch complete");
                        return;
                    }
                    c.suspend(saveToDb(items[i]), () => save(i + 1));
                }
                save(0);
            });
        });
        c.set(todoList, ["deploy", "celebrate"]);
        while (pending.length) {
            pending.shift()!();
            await settle();
        }
        expect(saved).toEqual(["buy milk", "write docs", "deploy", "celebrate"]);
        expect(log).toEqual(["batch complete", "batch complete"]);
        c.dispose(app);
    });
});

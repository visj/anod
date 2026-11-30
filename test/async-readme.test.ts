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

/** Lets every microtask and one macrotask run. */
const idle = () => new Promise<void>((r) => setTimeout(r, 0));

/** A request to the fake server: it settles once, with what the test responds. */
interface Req { key: string; settled: boolean; aborted: boolean; resolve(v: unknown): void; reject(e: unknown): void }

/**
 * A fake server: every request is a deferred, and `log` records each
 * "req key" and "abort key" in order. An abort rejects the request.
 */
function fakeServer() {
    const log: string[] = [];
    const reqs: Req[] = [];
    function call<T = string>(key: string, signal?: AbortSignal): Promise<T> {
        let res!: (value: T) => void, rej!: (error: unknown) => void;
        const promise = new Promise<T>((a, b) => {
            res = a;
            rej = b;
        });
        const req: Req = {
            key,
            settled: false,
            aborted: false,
            resolve(v) {
                if (!req.settled) {
                    req.settled = true;
                    res(v as T);
                }
            },
            reject(e) {
                if (!req.settled) {
                    req.settled = true;
                    rej(e);
                }
            }
        };
        log.push("req " + key);
        reqs.push(req);
        if (signal) {
            const onAbort = () => {
                if (req.settled) {
                    return;
                }
                req.aborted = true;
                log.push("abort " + key);
                req.reject(new Error("AbortError"));
            };
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
            }
        }
        return promise;
    }
    function find(key: string) {
        for (let i = 0; i < reqs.length; i++) {
            if (reqs[i].key === key && !reqs[i].settled) {
                return reqs[i];
            }
        }
        throw new Error("no open request " + key);
    }
    return {
        log,
        reqs,
        call,
        /** Answers the open request `key`, with `key` in upper case by default. */
        respond(key: string, v?: unknown) {
            find(key).resolve(v === void 0 ? key.toUpperCase() : v);
        },
        /** The keys of the requests still open. */
        open() {
            return reqs.filter((r) => !r.settled).map((r) => r.key);
        }
    };
}

/** Collects unhandled rejections until stop(). */
function trapRejections() {
    const seen: unknown[] = [];
    const fn = (e: unknown) => seen.push(e);
    process.on("unhandledRejection", fn);
    return {
        seen,
        stop() {
            process.off("unhandledRejection", fn);
        }
    };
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

    test("a debounced search (setup timer + resolve(fetch)): 1,000 keystrokes leave one timer and send one request", async () => {
        /** Each re-run's cleanup clears the timer its setup started; resolve() adopts the request's promise. */
        const api = fakeServer();
        const q = c.signal("");
        let live = 0;
        const ui: unknown[] = [];
        const app = c.root((c) => {
            const results = c.task(q, (text, c) => {
                const sig = c.controller().signal;
                c.suspend((resolve) => {
                    live++;
                    const t = setTimeout(() => {
                        live--;
                        resolve(api.call("search " + text, sig));
                    }, 5);
                    c.cleanup(() => {
                        clearTimeout(t);
                        live--;
                    });
                });
            });
            c.effect((c) => ui.push(c.loading(results) ? "…" : c.get(results)));
        });
        for (let i = 1; i <= 1000; i++) {
            c.set(q, "q" + i);
        }
        expect(live).toBe(1);
        await new Promise((r) => setTimeout(r, 20));
        expect(api.log).toEqual(["req search q1000"]);
        api.respond("search q1000", "R");
        await idle();
        expect(ui[ui.length - 1]).toBe("R");
        c.dispose(app);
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

    test("the guide's shield recipe: unmounting waits for a shielded request, whose AbortSignal.timeout fails it into its handler, then the shutdown hook runs", async () => {
        /** docs/guide/async.md: a shielded request bounded by AbortSignal.any([c.controller().signal, AbortSignal.timeout(ms)]). */
        const trap = trapRejections();
        try {
            const log: string[] = [];
            const fakeFetch = (signal: AbortSignal) =>
                new Promise<never>((res, rej) => {
                    signal.addEventListener("abort", () => rej(signal.reason));
                });
            const app = c.root((c) => {
                c.cleanup(() => log.push("shutdown finished"));
                c.spawn((c) => {
                    c.shield(true);
                    c.recover((e) => log.push("recover " + (e.error as Error).name));
                    c.cleanup(() => log.push("spawn cleanup"));
                    const signal = AbortSignal.any([c.controller().signal, AbortSignal.timeout(10)]);
                    c.suspend(fakeFetch(signal), () => {
                        log.push("unreachable");
                    });
                });
            });
            c.dispose(app);
            log.push("dispose returned");
            await new Promise((r) => setTimeout(r, 40));
            expect(log).toEqual(["dispose returned", "recover TimeoutError", "spawn cleanup", "shutdown finished"]);
            expect(trap.seen).toEqual([]);
        } finally {
            trap.stop();
        }
    });
});

describe("app flows", () => {
    test("an autosave bound to the draft saves each draft once, and a sibling shows the saving state", async () => {
        /** The effect that posts is bound to its input, and the saving state is read beside it, so the post never re-runs the effect that made it. */
        const api = fakeServer();
        const draft = c.signal("a");
        const doc = c.channel("");
        const ui: unknown[] = [];
        const app = c.root((c) => {
            c.effect(draft, (d, c) => {
                c.post(doc, (c) => {
                    c.set(doc, d);
                    c.suspend(api.call("save " + d), () => {});
                });
            });
            c.effect((c) => { ui.push(c.loading(doc) ? "saving" : "saved"); });
        });
        await idle();
        api.respond("save a", "a");
        await idle();
        c.set(draft, "ab");
        await idle();
        api.respond("save ab", "ab");
        await idle();
        expect(api.log).toEqual(["req save a", "req save ab"]);
        expect(ui).toEqual(["saved", "saving", "saved", "saving", "saved"]);
        c.dispose(app);
    });

    test("old route's request is aborted, its late response never shows, and the new route renders", async () => {
        const api = fakeServer();
        const ui: unknown[] = [];
        const route = c.signal("home");
        const app = c.root((c) => {
            c.effect(route, (r, c) => {
                const data = c.task((c) => c.suspend(api.call(r, c.controller().signal), (v) => v));
                c.effect((c) => {
                    ui.push(c.loading(data) ? r + ": loading" : r + ": " + c.get(data));
                });
                c.cleanup(() => api.log.push("unmount " + r));
            });
        });
        c.set(route, "about");
        await idle();
        api.respond("about");
        await idle();
        expect(api.log).toEqual(["req home", "abort home", "unmount home", "req about"]);
        expect(ui).toEqual(["home: loading", "about: loading", "about: ABOUT"]);
        c.dispose(app);
        expect(api.log[api.log.length - 1]).toBe("unmount about");
    });

    test("unmounting the app while nested requests are in flight aborts them all, and nothing rejects unhandled", async () => {
        const trap = trapRejections();
        try {
            const api = fakeServer();
            const ui: unknown[] = [];
            const app = c.root((c) => {
                const user = c.task((c) => c.suspend(api.call("user", c.controller().signal), (v) => v));
                c.spawn((c) => {
                    c.suspend(user, (u) => {
                        c.suspend(api.call("posts:" + u, c.controller().signal), (posts) => {
                            ui.push(posts);
                        });
                    });
                });
                c.effect((c) => {
                    const inner = c.task((c) => c.suspend(api.call("inner", c.controller().signal), (v) => v));
                    c.effect((c) => ui.push("inner " + (c.loading(inner) ? "…" : c.get(inner))));
                });
            });
            api.respond("user", "u1");
            await idle();
            expect(api.open()).toEqual(["inner", "posts:u1"]);
            c.dispose(app);
            await idle();
            expect(api.open()).toEqual([]);
            expect(api.reqs.filter((r) => r.aborted).map((r) => r.key).sort()).toEqual(["inner", "posts:u1"]);
            expect(ui).toEqual(["inner …"]);
            expect(trap.seen).toEqual([]);
        } finally {
            trap.stop();
        }
    });

    test("user -> projects -> details: switching user mid-chain aborts the chain and shows only the new user's data", async () => {
        const api = fakeServer();
        const ui: unknown[] = [];
        const userId = c.signal(1);
        const app = c.root((c) => {
            const user = c.task(userId, (id, c) => c.suspend(api.call("user" + id, c.controller().signal), (v) => v));
            const projects = c.task((c) => {
                c.suspend(user, (u) => {
                    c.suspend(api.call("projects:" + u, c.controller().signal), (v) => v);
                });
            });
            const details = c.task((c) => {
                c.suspend(projects, (p) => {
                    c.suspend(api.call("details:" + p, c.controller().signal), (v) => v);
                });
            });
            c.effect((c) => {
                if (c.loading([user, projects, details])) {
                    ui.push("loading");
                } else {
                    ui.push(c.get(user) + "/" + c.get(projects) + "/" + c.get(details));
                }
            });
        });
        api.respond("user1", "U1");
        await idle();
        api.respond("projects:U1", "P1");
        await idle();
        /** details:P1 is in flight. */
        c.set(userId, 2);
        await idle();
        api.respond("user2", "U2");
        await idle();
        api.respond("projects:U2", "P2");
        await idle();
        api.respond("details:P2", "D2");
        await idle();
        expect(api.log).toEqual([
            "req user1",
            "req projects:U1",
            "req details:P1",
            "req user2",
            "abort details:P1",
            "req projects:U2",
            "req details:P2"
        ]);
        expect(ui.filter((x) => x !== "loading")).toEqual(["U2/P2/D2"]);
        expect(ui[ui.length - 1]).toBe("U2/P2/D2");
        c.dispose(app);
    });
});

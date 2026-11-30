import { describe, test, expect, describeSrc } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { Channel, Effect, Post, ReadonlySignal } from "#anod";

/* c.post(channel, fn, arg): a write that takes time. What it writes to */
/* its channel is shown at once, kept when the post settles, dropped if */
/* it fails, and then the channel holds the error.                      */
/* -------------------------------------------------------------------- */

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Runs body in its own process, where an unhandled rejection can be
 *  recorded, and parses the JSON it prints. */
function runIsolated(body: string): unknown {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script =
        `import { c, Status } from ${JSON.stringify(src)};\n` +
        `const rejected = []; process.on("unhandledRejection", (r) => { rejected.push(r !== null && typeof r === "object" && "error" in r ? String(r.error.message) : String(r)); });\n` +
        body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

/** A fake endpoint: each call waits until the test answers it. */
function endpoint<A = unknown, R = unknown>() {
    const calls: { arg: A | undefined; resolve(value?: R): void; reject(error: unknown): void }[] = [];
    const api = (arg?: A) => new Promise<R>((resolve, reject) => {
        /** A test may answer with nothing, where the post ignores the answer. */
        calls.push({ arg, resolve: (value) => resolve(value as R), reject });
    });
    api.calls = calls;
    api.args = () => calls.map((call) => call.arg);
    return api;
}

/** A post in the callback form: the request waits for the test. */
function requests() {
    const open: { tag: unknown; ok(answer?: unknown): void; fail(err: unknown): void }[] = [];
    const sent: unknown[] = [];
    /** The answer is the post's step: what onAnswer writes is the post's.
     *  A is what the test answers with, the tag's type unless named. */
    const request = <T, A = T>(c: Post, tag: T, onAnswer?: (answer: A) => unknown) => {
        c.suspend<A>((resolve, reject) => {
            sent.push(tag);
            open.push({
                tag,
                ok(answer) {
                    resolve(answer as A);
                },
                fail(err) {
                    reject(err);
                },
            });
        }, onAnswer);
    };
    const take = (tag: unknown) => {
        const i = open.findIndex((r) => r.tag === tag);
        return open.splice(i, 1)[0];
    };
    return { request, sent, take };
}

/** A reader of a channel: each value it shows, or its error's message,
 *  and whether it is loading. */
function watch<T>(ch: ReadonlySignal<T>) {
    const seen: [T | string, boolean][] = [];
    c.effect((c) => {
        const err = c.error(ch);
        seen.push([err !== null ? "error: " + (err.error as Error).message : c.get(ch), c.loading(ch)]);
    });
    return seen;
}

/** The value a channel holds under its error: c.peek() gives it, and an
 *  updater is given the same. The write ends the error: call it last. */
function under<T>(ch: Channel<T>): T {
    const peeked = c.peek(ch);
    let value!: T;
    c.set(ch, (v) => {
        value = v;
        return v;
    });
    expect(value).toBe(peeked);
    return value;
}

describe("c.post()", () => {
    describe("a post with no request", () => {
        test("writes its values in one tick, and settles in it", () => {
            const a = c.channel(1);
            const b = c.channel(2);
            const seen: number[][] = [];
            c.effect((c) => { seen.push([c.get(a), c.get(b)]); });
            c.post(a, (c, n) => {
                c.set(a, n);
                c.set(b, n + 1);
            }, 10);
            expect(seen).toEqual([[1, 2], [10, 11]]);
            expect([a.is(Status.Loading), b.is(Status.Loading)]).toEqual([false, false]);
        });

        test("passes its arg, and a context with set, suspend, post and version", () => {
            const ch = c.channel(0);
            let got;
            c.post(ch, (c, arg) => {
                got = [arg, typeof c.set, typeof c.suspend, typeof c.post, typeof c.version()];
            }, "arg");
            expect(got).toEqual(["arg", "function", "function", "function", "number"]);
        });

        test("that throws writes nothing, and throws to the caller of c.post()", () => {
            const a = c.channel(1);
            let caught;
            try {
                c.post(a, (c) => {
                    c.set(a, 2);
                    throw new Error("boom");
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.type).toBe(Defect.Panic);
            expect(caught.error.message).toBe("boom");
            expect(c.peek(a)).toBe(1);
            expect([a.is(Status.Loading), a.is(Status.Error)]).toEqual([false, false]);
        });

        test("writes a signal and a compute as any run does", () => {
            const ch = c.channel(0);
            const s = c.signal(1);
            const d = c.compute(() => 1);
            c.post(ch, (c) => {
                c.set(s, 2);
                c.set(d, 3);
            });
            expect([c.peek(s), c.peek(d)]).toEqual([2, 3]);
        });

        /** A post's writes sit where it started: a plain write made in
         *  its fn is newer than that, and lands over them, whatever order
         *  the fn made them in. */
        test("a plain write to its channel made in its fn lands over its own write", () => {
            const ch = c.channel("base");
            /** The root that posts writes plain from the post's fn: the
             *  global c can't be used there. */
            const r = c.root((rc) => {
                rc.post(ch, (pc) => {
                    rc.set(ch, "plain");
                    pc.set(ch, "post");
                });
            });
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual(["plain", false]);
            c.dispose(r);
        });
    });

    describe("a post with a request", () => {
        test("shows its write at once, and the channel is loading until it settles", () => {
            const { request, sent, take } = requests();
            const qty = c.channel(1);
            c.post(qty, (c, n) => {
                c.set(qty, n);
                request(c, n);
            }, 2);
            expect(c.peek(qty)).toBe(2);
            expect(qty.is(Status.Loading)).toBe(true);
            expect(sent).toEqual([2]);
            take(2).ok();
            expect(c.peek(qty)).toBe(2);
            expect(qty.is(Status.Loading)).toBe(false);
        });

        test("the channel starts loading when the tick that started the post commits", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            let inside;
            c.batch(() => {
                c.post(ch, (c) => {
                    c.set(ch, 2);
                    request(c, "a");
                });
                inside = [c.peek(ch), ch.is(Status.Loading)];
            });
            expect(inside).toEqual([1, false]);
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([2, true]);
            take("a").ok();
            expect(ch.is(Status.Loading)).toBe(false);
        });

        test("a post made in another post's fn queues after it", () => {
            const { request, sent, take } = requests();
            const ch = c.channel("");
            c.post(ch, (c) => {
                c.post(ch, (c) => {
                    c.set(ch, (v) => v + "inner");
                    request(c, "inner");
                });
                c.set(ch, (v) => v + "outer");
                request(c, "outer");
            });
            expect(sent).toEqual(["outer"]);
            expect(c.peek(ch)).toBe("outerinner");
            take("outer").ok();
            expect(sent).toEqual(["outer", "inner"]);
            take("inner").ok();
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual(["outerinner", false]);
        });

        test("a reader runs for the write, and once more when loading ends", () => {
            const { request, take } = requests();
            const qty = c.channel(1);
            const seen: ((number | boolean)[])[] = [];
            c.effect((c) => { seen.push([c.get(qty), c.loading(qty)]); });
            c.post(qty, (c) => {
                c.set(qty, 2);
                request(c, "a");
            });
            expect(seen).toEqual([[1, false], [2, true]]);
            take("a").ok();
            expect(seen).toEqual([[1, false], [2, true], [2, false]]);
        });

        test("that fails takes its write back, and the channel holds the error", () => {
            const { request, take } = requests();
            const qty = c.channel(1);
            const seen = watch(qty);
            c.post(qty, (c) => {
                c.set(qty, 2);
                request(c, "a");
            });
            /** Nothing is thrown to the caller of reject. */
            take("a").fail(new Error("offline"));
            expect(seen).toEqual([[1, false], [2, true], ["error: offline", false]]);
            expect([qty.is(Status.Error), qty.is(Status.Loading)]).toEqual([true, false]);
            expect(under(qty)).toBe(1);
        });

        test("the server's answer and the settle reach a reader in one run", () => {
            const { request, take } = requests();
            const qty = c.channel(1);
            const total = c.signal(100);
            const seen: ((number | boolean)[])[] = [];
            c.effect((c) => { seen.push([c.get(qty), c.get(total), c.loading(qty)]); });
            c.post(qty, (c) => {
                c.set(qty, 4);
                request(c, "a", (answer: { qty: number; total: number }) => {
                    c.set(qty, answer.qty);
                    c.set(total, answer.total);
                });
            });
            expect(seen).toEqual([[1, 100, false], [4, 100, true]]);
            take("a").ok({ qty: 3, total: 300 });
            expect(seen).toEqual([[1, 100, false], [4, 100, true], [3, 300, false]]);
        });

        test("a request that throws fails the post: the channel holds the error, and nothing is thrown", () => {
            const qty = c.channel(1);
            c.post(qty, (c) => {
                c.set(qty, 2);
                c.suspend(() => { throw new Error("bad request"); });
            });
            expect(qty.is(Status.Error)).toBe(true);
            expect((c.error(qty)!.error as Error).message).toBe("bad request");
            expect(under(qty)).toBe(1);
        });

        test("a request that returns a promise is adopted", async () => {
            const api = endpoint();
            const qty = c.channel(1);
            c.post(qty, (c, n) => {
                c.set(qty, n);
                c.suspend(() => api(n));
            }, 2);
            expect(api.args()).toEqual([2]);
            expect(qty.is(Status.Loading)).toBe(true);
            api.calls[0].resolve();
            await tick();
            expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([2, false]);
        });

        test("resolves once: a second resolve or a late reject is ignored", () => {
            const qty = c.channel(1);
            let res!: (value: void | PromiseLike<void>) => void, rej!: (error: unknown) => void;
            c.post(qty, (c) => {
                c.set(qty, 2);
                c.suspend((resolve, reject) => { res = resolve; rej = reject; });
            });
            res();
            res();
            rej(new Error("late"));
            expect(c.peek(qty)).toBe(2);
            expect(qty.is(Status.Error)).toBe(false);
        });

        test("a second suspend while the request is open throws to the caller of c.post()", () => {
            const ch = c.channel(1);
            let caught;
            try {
                c.post(ch, (c) => {
                    c.suspend(() => {});
                    c.suspend(() => {});
                });
            } catch (err) {
                caught = err;
            }
            expect(String(caught.error.message)).toContain("suspend");
            expect([ch.is(Status.Loading), ch.is(Status.Error)]).toEqual([false, false]);
        });
    });

    describe("several posts on one channel", () => {
        test("a post that settles in front of a post that has written nothing yet runs its updater once", () => {
            const { request, take } = requests();
            const qty = c.channel(1);
            let runs = 0;
            c.batch(() => {
                c.post(qty, (c) => {
                    c.set(qty, (n) => {
                        runs++;
                        return n + 1;
                    });
                });
                c.post(qty, (c) => {
                    request(c, "b", () => {
                        c.set(qty, (n) => n * 10);
                    });
                });
            });
            expect([c.peek(qty), qty.is(Status.Loading), runs]).toEqual([2, true, 1]);
            take("b").ok();
            expect([c.peek(qty), qty.is(Status.Loading), runs]).toEqual([20, false, 1]);
        });

        test("the cart: three clicks, the second fails, the server clamps the third", () => {
            const { request, sent, take } = requests();
            const qty = c.channel(1);
            const seen = watch(qty);
            const setQty = (c: Post, n: number) => {
                c.set(qty, n);
                request(c, n, (answer) => { c.set(qty, answer); });
            };
            c.post(qty, setQty, 2);
            c.post(qty, setQty, 3);
            c.post(qty, setQty, 4);
            expect(c.peek(qty)).toBe(4);
            expect(sent).toEqual([2]);
            take(2).ok(2);
            expect(c.peek(qty)).toBe(4);
            expect(sent).toEqual([2, 3]);
            take(3).fail(new Error("offline"));
            expect([qty.is(Status.Error), qty.is(Status.Loading)]).toEqual([true, true]);
            expect(sent).toEqual([2, 3, 4]);
            take(4).ok(3);
            expect(c.peek(qty)).toBe(3);
            expect([qty.is(Status.Error), qty.is(Status.Loading)]).toEqual([false, false]);
            /** The shown value never went back: the failure showed as an
             *  error, which the server's own correction ended. */
            expect(seen).toEqual([[1, false], [2, true], [3, true], [4, true], ["error: offline", true], [3, false]]);
        });

        test("requests go one at a time, in the order the posts started", () => {
            const { request, sent, take } = requests();
            const list = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                request(c, item);
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            c.post(list, add, "c");
            expect(c.peek(list)).toBe("abc");
            expect(sent).toEqual(["a"]);
            take("a").ok();
            expect(sent).toEqual(["a", "b"]);
            take("b").ok();
            expect(sent).toEqual(["a", "b", "c"]);
            take("c").ok();
            expect(c.peek(list)).toBe("abc");
        });

        test("a failure removes its own updater, and the later ones replay", () => {
            const { request, take } = requests();
            const list = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                request(c, item);
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            c.post(list, add, "c");
            take("a").fail(new Error("no"));
            take("b").ok();
            take("c").ok();
            expect(under(list)).toBe("bc");
        });

        test("the newer post settles, then the older fails: only the older's updater is taken back", async () => {
            const api = endpoint();
            const qty = c.channel(1);
            c.post(qty, (c) => { c.set(qty, (n) => n + 1); return api(); });
            c.post(qty, (c) => { c.set(qty, (n) => n + 10); return api(); });
            expect(c.peek(qty)).toBe(12);
            api.calls[1].resolve();
            await tick();
            expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([12, true]);
            api.calls[0].reject(new Error("offline"));
            await tick();
            expect([qty.is(Status.Error), qty.is(Status.Loading), (c.error(qty)!.error as Error).message]).toEqual([true, false, "offline"]);
            expect(under(qty)).toBe(11);
        });

        test("an answer lands at its own post's place, under the later writes", () => {
            const { request, take } = requests();
            const list = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                request(c, item, (saved) => {
                    c.set(list, (v) => v.replace(item, saved));
                });
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            take("a").ok("A");
            expect(c.peek(list)).toBe("Ab");
            take("b").ok("B");
            expect(c.peek(list)).toBe("AB");
        });

        test("a full value in an answer does not hide the writes after it", () => {
            const { request, take } = requests();
            const list = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                request(c, item, (full) => { c.set(list, full); });
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            take("a").ok("[a]");
            expect(c.peek(list)).toBe("[a]b");
            take("b").ok("[a][b]");
            expect(c.peek(list)).toBe("[a][b]");
        });

        test("a confirmed write runs no reader for its value", () => {
            const { request, take } = requests();
            const list = c.channel("");
            let runs = 0;
            c.compute((c) => { runs++; return c.get(list); }, void 0, void 0);
            const d = c.compute((c) => { runs++; return c.get(list).length; });
            c.effect((c) => { c.get(d); });
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                request(c, item);
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            const before = runs;
            take("a").ok();
            /** The first post settled, the second still shows: nothing changed. */
            expect(runs).toBe(before);
            expect(c.peek(list)).toBe("ab");
        });

        test("posts on different channels send at once", () => {
            const { request, sent } = requests();
            const a = c.channel(1);
            const b = c.channel(1);
            c.post(a, (c) => { c.set(a, 2); request(c, "a"); });
            c.post(b, (c) => { c.set(b, 2); request(c, "b"); });
            expect(sent).toEqual(["a", "b"]);
        });

        test("its writes to the channel land in one tick, and are kept or dropped together", () => {
            const { request, take } = requests();
            const board = c.channel({ from: "xy", to: "" });
            const seen: string[] = [];
            c.effect((c) => {
                if (c.error(board) === null) {
                    seen.push(c.get(board).from + "|" + c.get(board).to);
                }
            });
            const move = (c: Post, item: string) => {
                c.set(board, (v) => ({ from: v.from.replace(item, ""), to: v.to }));
                c.set(board, (v) => ({ from: v.from, to: v.to + item }));
                request(c, item);
            };
            c.post(board, move, "x");
            expect(seen).toEqual(["xy|", "y|x"]);
            c.post(board, move, "y");
            take("x").fail(new Error("no"));
            take("y").ok();
            expect(board.is(Status.Loading)).toBe(false);
            const v = under(board);
            expect(v!.from + "|" + v!.to).toBe("x|y");
        });

        test("a post waits only for the older posts on its own channel, not on one it writes plainly", () => {
            const { request, sent, take } = requests();
            const a = c.channel(0);
            const b = c.channel(0);
            c.post(a, (c) => { c.set(a, 1); request(c, "A"); });
            c.post(b, (c) => { c.set(a, 2); c.set(b, 2); request(c, "B"); });
            expect(sent).toEqual(["A", "B"]);
            /** Its write to a is a plain one: it lands after the guess. */
            expect([c.peek(a), c.peek(b)]).toEqual([2, 2]);
            take("B").ok();
            take("A").ok();
            expect([c.peek(a), c.peek(b), a.is(Status.Loading), b.is(Status.Loading)]).toEqual([2, 2, false, false]);
        });

        test("an older post whose write comes in a later step still sends first", async () => {
            const sent: string[] = [];
            const open: Record<string, () => void> = {};
            const gate: Record<string, () => void> = {};
            const ch = c.channel("");
            const run = (name: string) => c.post(ch, (c) => {
                c.suspend(new Promise<void>((resolve) => { gate[name] = resolve; }), () => {
                    c.set(ch, (v) => v + name);
                    c.suspend(() => new Promise<void>((resolve) => {
                        sent.push(name);
                        open[name] = resolve;
                    }));
                });
            });
            run("old");
            run("new");
            gate.new();
            await tick();
            gate.old();
            await tick();
            expect(sent).toEqual(["old"]);
            open.old();
            await tick();
            expect(sent).toEqual(["old", "new"]);
            open.new();
            await tick();
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual(["oldnew", false]);
        });
    });

    describe("a post that fails", () => {
        test("puts its channel in the error state: a global c.error() gives the Defect, and a global read the value taken back", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            c.post(ch, (c) => {
                c.set(ch, 2);
                request(c, "a");
            });
            const err = new Error("offline");
            take("a").fail(err);
            const defect = c.error(ch);
            expect(defect).toBeInstanceOf(Defect);
            expect(defect!.type).toBe(Defect.Panic);
            expect(defect!.error).toBe(err);
            expect(c.peek(ch)).toBe(1);
            expect(c.get(ch)).toBe(1);
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
        });

        test("c.error() gives the Defect in a run, and c.get() the value taken back, without throwing", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            const seen: ((string | number | null)[])[] = [];
            c.effect((c) => {
                const err = c.error(ch);
                let value;
                try {
                    value = c.get(ch);
                } catch (e) {
                    value = "threw";
                }
                seen.push([err === null ? null : (err.error as Error).message, value]);
            });
            c.post(ch, (c) => {
                c.set(ch, 2);
                request(c, "a");
            });
            take("a").fail(new Error("no"));
            expect(seen).toEqual([[null, 1], [null, 2], ["no", 1]]);
        });

        test("goes to no handler of the owner that posted, and is thrown to no one", () => {
            const { request, take } = requests();
            const qty = c.channel(1);
            const errors: string[] = [];
            const r = c.root((c) => {
                c.recover((err) => { errors.push((err.error as Error).message); });
                c.post(qty, (c) => {
                    c.set(qty, 2);
                    request(c, "a");
                });
            });
            let threw = false;
            try {
                take("a").fail(new Error("offline"));
            } catch (err) {
                threw = true;
            }
            expect([errors, threw]).toEqual([[], false]);
            expect((c.error(qty)!.error as Error).message).toBe("offline");
            expect(c.peek(qty)).toBe(1);
            c.dispose(r);
        });

        test("whose owner was disposed fails on its channel all the same: reject() throws nothing, and no handler is asked", () => {
            for (const disposed of ["effect", "root"]) {
                const qty = c.channel(1);
                let fail!: (error?: unknown) => void;
                const errors: unknown[] = [];
                let eff!: Effect;
                const r = c.root((c) => {
                    c.recover((err) => { errors.push(err); return true; });
                    eff = c.effect((c) => {
                        c.post(qty, (c) => {
                            c.set(qty, 2);
                            c.suspend((_, reject) => { fail = reject; });
                        });
                    });
                });
                c.dispose(disposed === "effect" ? eff : r);
                let threw = false;
                try {
                    fail(new Error("offline"));
                } catch (err) {
                    threw = true;
                }
                expect([disposed, threw, errors.length]).toEqual([disposed, false, 0]);
                expect([qty.is(Status.Error), (c.error(qty)!.error as Error).message]).toEqual([true, "offline"]);
                expect(under(qty)).toBe(1);
                c.dispose(r);
            }
        });

        test("that never wrote still puts its channel in the error state", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            const seen = watch(ch);
            c.post(ch, (c) => { request(c, "a"); });
            expect(ch.is(Status.Loading)).toBe(true);
            take("a").fail(new Error("no"));
            /** Its readers are told when it starts loading, whatever the value. */
            expect(seen).toEqual([[1, false], [1, true], ["error: no", false]]);
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
            expect(under(ch)).toBe(1);
        });

        test("keeps the error while other posts to the channel are in flight, and through their settling", () => {
            const { request, take } = requests();
            const ch = c.channel("");
            const seen = watch(ch);
            const add = (c: Post, item: string) => {
                c.set(ch, (v) => v + item);
                request(c, item);
            };
            c.post(ch, add, "a");
            c.post(ch, add, "b");
            take("a").fail(new Error("no"));
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, true]);
            take("b").ok();
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
            expect(seen).toEqual([["", false], ["a", true], ["ab", true], ["error: no", true], ["error: no", false]]);
            expect(under(ch)).toBe("b");
        });

        test("keeps the error when an older post settles after it", async () => {
            const api = endpoint();
            const ch = c.channel("");
            c.post(ch, (c, item) => {
                c.set(ch, (v) => v + item);
                return api(item);
            }, "a");
            c.post(ch, (c, item) => {
                c.set(ch, (v) => v + item);
                return api(item);
            }, "b");
            api.calls[1].reject(new Error("no"));
            await tick();
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, true]);
            api.calls[0].resolve();
            await tick();
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
            expect(under(ch)).toBe("a");
        });

        test("a plain write after the failure ends the error", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            const seen = watch(ch);
            c.post(ch, (c) => {
                c.set(ch, 2);
                request(c, "a");
            });
            take("a").fail(new Error("no"));
            c.set(ch, 5);
            expect([ch.is(Status.Error), c.peek(ch)]).toEqual([false, 5]);
            expect(seen).toEqual([[1, false], [2, true], ["error: no", false], [5, false]]);
        });

        test("a plain write after the failure, while posts are in flight, ends the error", () => {
            const { request, take } = requests();
            const ch = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(ch, (v) => v + item);
                request(c, item);
            };
            c.post(ch, add, "a");
            c.post(ch, add, "b");
            take("a").fail(new Error("no"));
            c.set(ch, (v) => v + "+plain");
            expect([ch.is(Status.Error), ch.is(Status.Loading), c.peek(ch)]).toEqual([false, true, "b+plain"]);
            take("b").ok();
            expect([ch.is(Status.Error), ch.is(Status.Loading), c.peek(ch)]).toEqual([false, false, "b+plain"]);
        });

        test("a plain write made before the failure does not end it", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
            c.set(ch, (v) => v + 10);
            expect(c.peek(ch)).toBe(12);
            take("a").fail(new Error("no"));
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
            expect(under(ch)).toBe(11);
        });

        test("a new post's write ends the error at once, over the last value", () => {
            const { request, take } = requests();
            const ch = c.channel("ok");
            const seen = watch(ch);
            c.post(ch, (c) => { c.set(ch, "guess"); request(c, "a"); });
            take("a").fail(new Error("no"));
            c.post(ch, (c) => {
                c.set(ch, (v) => v + "+b");
                request(c, "b");
            });
            expect([ch.is(Status.Error), ch.is(Status.Loading), c.peek(ch)]).toEqual([false, true, "ok+b"]);
            take("b").ok();
            expect([ch.is(Status.Error), ch.is(Status.Loading), c.peek(ch)]).toEqual([false, false, "ok+b"]);
            expect(seen).toEqual([["ok", false], ["guess", true], ["error: no", false], ["ok+b", true], ["ok+b", false]]);
        });

        test("a retry posted by a reader of the error takes over cleanly, and its write ends the error", () => {
            const t = c.channel(1);
            const open: { attempt: number; resolve(value?: unknown): void; reject(error: unknown): void }[] = [];
            function inc(c: Post, attempt: number) {
                c.set(t, (n) => n + 1);
                c.suspend((resolve, reject) => { open.push({ attempt, resolve, reject }); });
            }
            c.root((c) => {
                c.effect((c) => {
                    if (c.error(t) !== null && open.length === 1) {
                        c.post(t, inc, 2);
                    }
                });
                c.post(t, inc, 1);
            });
            open[0].reject(new Error("offline"));
            expect(open.length).toBe(2);
            expect([c.peek(t), t.is(Status.Loading), t.is(Status.Error)]).toEqual([2, true, false]);
            open[1].resolve();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([2, false]);
        });

        test("a new post's write in a later step ends the error then, not when the post starts", async () => {
            const { request, take } = requests();
            const api = endpoint();
            const ch = c.channel(1);
            c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
            take("a").fail(new Error("no"));
            c.post(ch, (c) => {
                c.suspend(() => api(), (answer) => { c.set(ch, answer); });
            });
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, true]);
            api.calls[0].resolve(7);
            await tick();
            expect([ch.is(Status.Error), ch.is(Status.Loading), c.peek(ch)]).toEqual([false, false, 7]);
        });

        test("a new post that writes nothing does not end the error, starting or settling", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
            take("a").fail(new Error("no"));
            c.post(ch, (c) => { request(c, "b"); });
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, true]);
            take("b").ok();
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
            c.post(ch, () => {});
            expect(ch.is(Status.Error)).toBe(true);
            expect(under(ch)).toBe(1);
        });

        test("a second failure replaces the first error", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            const add = (c: Post, n: number) => { c.set(ch, n); request(c, n); };
            c.post(ch, add, 2);
            c.post(ch, add, 3);
            take(2).fail(new Error("first"));
            take(3).fail(new Error("second"));
            expect((c.error(ch)!.error as Error).message).toBe("second");
            expect(ch.is(Status.Loading)).toBe(false);
            expect(under(ch)).toBe(1);
        });

        test("two that fail, the newer first: the value from before both, with the last error", async () => {
            const api = endpoint();
            const qty = c.channel(1);
            c.post(qty, (c) => { c.set(qty, (n) => n * 2); return api(); });
            c.post(qty, (c) => { c.set(qty, (n) => n + 3); return api(); });
            expect(c.peek(qty)).toBe(5);
            api.calls[1].reject(new Error("a"));
            await tick();
            /** The older post's updater is replayed under the error. */
            expect([(c.error(qty)!.error as Error).message, c.peek(qty)]).toEqual(["a", 2]);
            api.calls[0].reject(new Error("b"));
            await tick();
            expect([(c.error(qty)!.error as Error).message, qty.is(Status.Loading)]).toEqual(["b", false]);
            expect(under(qty)).toBe(1);
        });

        test("a throw in a step fails it", async () => {
            const api = endpoint();
            const ch = c.channel(1);
            c.post(ch, (c) => {
                c.set(ch, 2);
                c.suspend(() => api(), () => { throw new Error("parse"); });
            });
            api.calls[0].resolve();
            await tick();
            expect((c.error(ch)!.error as Error).message).toBe("parse");
            expect(under(ch)).toBe(1);
        });

        test("a step that writes, makes a request and throws sends nothing: the post fails, and its writes are taken back", async () => {
            const ch = c.channel(1);
            let sent = 0;
            let answer!: () => void;
            c.post(ch, (c) => {
                c.suspend((resolve) => { answer = resolve; }, () => {
                    c.set(ch, 3);
                    c.suspend(() => { sent++; });
                    throw new Error("invalid");
                });
            });
            expect(() => answer()).not.toThrow();
            await tick();
            expect([ch.is(Status.Loading), ch.is(Status.Error), (c.error(ch)!.error as Error).message]).toEqual([false, true, "invalid"]);
            expect(sent).toBe(0);
            expect(under(ch)).toBe(1);
        });

        test("a thenable its fn returns that rejects fails it", async () => {
            const api = endpoint();
            const ch = c.channel(1);
            c.post(ch, (c) => {
                c.set(ch, 2);
                return api();
            });
            api.calls[0].reject(new Error("no"));
            await tick();
            expect((c.error(ch)!.error as Error).message).toBe("no");
            expect(under(ch)).toBe(1);
        });

        test("a request and a returned thenable are two ends, which fail it before the channel ever loads", async () => {
            const ch = c.channel(1);
            const seen = watch(ch);
            c.post(ch, (c) => {
                c.set(ch, 2);
                c.suspend(() => {});
                return Promise.resolve();
            });
            await tick();
            expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
            expect(seen.filter((entry) => entry[1])).toEqual([]);
            expect(under(ch)).toBe(1);
        });

        test("onReject that returns handles it: the post succeeds, and its write is kept", () => {
            const ch = c.channel(1);
            let handled;
            let fail!: (error?: unknown) => void;
            c.post(ch, (c) => {
                c.set(ch, 2);
                c.suspend((_, reject) => { fail = reject; }, () => {}, (err) => { handled = (err.error as Error).message; });
            });
            fail(new Error("no"));
            expect(handled).toBe("no");
            expect([c.peek(ch), ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([2, false, false]);
        });

        test("onReject that throws fails it", () => {
            const ch = c.channel(1);
            let fail!: (error?: unknown) => void;
            c.post(ch, (c) => {
                c.set(ch, 2);
                c.suspend((_, reject) => { fail = reject; }, () => {}, () => { throw new Error("rethrown"); });
            });
            fail(new Error("no"));
            expect((c.error(ch)!.error as Error).message).toBe("rethrown");
            expect(under(ch)).toBe(1);
        });

        test("a throw in its fn goes to the caller: its request is never sent, and the channel never loads or fails", () => {
            const ch = c.channel(1);
            const seen = watch(ch);
            let sent = false;
            let caught;
            try {
                c.post(ch, (c) => {
                    c.set(ch, 2);
                    c.suspend(() => { sent = true; });
                    throw new Error("boom");
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.error.message).toBe("boom");
            expect([sent, c.peek(ch), ch.is(Status.Loading), ch.is(Status.Error)]).toEqual([false, 1, false, false]);
            expect(seen).toEqual([[1, false]]);
        });

        test("a throw in its fn leaves an error the channel holds as it was", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
            take("a").fail(new Error("no"));
            expect(() => {
                c.post(ch, (c) => {
                    c.set(ch, 3);
                    throw new Error("boom");
                });
            }).toThrow();
            expect((c.error(ch)!.error as Error).message).toBe("no");
            expect(under(ch)).toBe(1);
        });

        test("a post made in a post fails only its own channel", () => {
            const { request, take } = requests();
            const outer = c.channel(1);
            const inner = c.channel(1);
            c.post(outer, (c) => {
                c.set(outer, 2);
                c.post(inner, (c) => {
                    c.set(inner, 2);
                    request(c, "inner");
                });
                request(c, "outer");
            });
            take("inner").fail(new Error("inner failed"));
            take("outer").ok();
            expect((c.error(inner)!.error as Error).message).toBe("inner failed");
            expect(c.peek(inner)).toBe(1);
            expect([c.peek(outer), outer.is(Status.Error)]).toEqual([2, false]);
        });

        test("a waiter in a batch reads the whole batch when it sees the error", () => {
            const s = c.signal(1), s2 = c.signal(10);
            const saw: string[] = [];
            const x = c.compute((c) => { const v = c.get(s) + "," + c.get(s2); saw.push(v); return v; });
            const rr = c.compute((c) => "rr(" + c.get(x) + ")");
            saw.length = 0;
            const t = c.channel("base");
            let fail!: (error: unknown) => void, seen;
            c.effect((c) => {
                if (c.error(t) !== null) {
                    seen = c.peek(rr);
                }
            });
            c.post(t, (pc) => {
                pc.set(t, "guess");
                pc.suspend((_, reject) => { fail = reject; });
            });
            c.batch(() => {
                c.set(s, 2);
                fail(new Error("no"));
                c.set(s2, 20);
            });
            expect(seen).toBe("rr(2,20)");
            expect(saw).toEqual(["2,20"]);
            expect(c.peek(rr)).toBe("rr(2,20)");
        });
    });

    describe("a post whose first argument is not a live channel", () => {
        test("on a signal: its writes are plain, and its failure is ignored", () => {
            const { request, take } = requests();
            const s = c.signal(1);
            // @ts-expect-error: c.post() takes a channel; this pins a post to another sender
            c.post(s, (c) => {
                c.set(s, 2);
                request(c, "a");
            });
            expect(c.peek(s)).toBe(2);
            take("a").fail(new Error("no"));
            expect([c.peek(s), s.is(Status.Error)]).toEqual([2, false]);
        });

        test("on a task: its writes are plain, and it neither loads nor fails the task", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            // @ts-expect-error: c.post() takes a channel; this pins a post to another sender
            c.post(t, (c) => {
                c.set(t, 2);
                request(c, "a");
            });
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([2, false]);
            take("a").fail(new Error("no"));
            expect([c.peek(t), t.is(Status.Error), t.is(Status.Loading)]).toEqual([2, false, false]);
        });

        test("on a disposed channel: its request is sent, and its failure is ignored", () => {
            const { request, sent, take } = requests();
            const ch = c.channel(1);
            const s = c.signal(1);
            c.dispose(ch);
            c.post(ch, (c) => {
                c.set(s, 2);
                request(c, "a");
            });
            expect([sent, c.peek(s)]).toEqual([["a"], 2]);
            expect(() => take("a").fail(new Error("no"))).not.toThrow();
        });
    });

    describe("a plain write to a channel", () => {
        test("with no post: it is the value at once", () => {
            const t = c.channel(1);
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(t)); });
            c.set(t, 5);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([5, false]);
            expect(seen).toEqual([1, 5]);
        });

        test("while posts are unsettled: it shows at once, and nothing is dropped", () => {
            const { request, sent, take } = requests();
            const qty = c.channel(1);
            const setQty = (c: Post, n: number) => {
                c.set(qty, n);
                request(c, n, (answer) => { c.set(qty, answer); });
            };
            c.post(qty, setQty, 2);
            c.post(qty, setQty, 3);
            c.set(qty, 10);
            expect(c.peek(qty)).toBe(10);
            expect(qty.is(Status.Loading)).toBe(true);
            take(2).ok(2);
            expect(c.peek(qty)).toBe(10);
            expect(sent).toEqual([2, 3]);
            take(3).ok(3);
            expect(c.peek(qty)).toBe(10);
            expect(qty.is(Status.Loading)).toBe(false);
        });

        test("an updater while posts are unsettled is replayed: it is applied over what the posts leave", () => {
            const { request, take } = requests();
            const qty = c.channel(1);
            c.post(qty, (c) => { c.set(qty, 2); request(c, "a"); });
            c.set(qty, (v) => v + 10);
            expect(c.peek(qty)).toBe(12);
            take("a").fail(new Error("no"));
            expect(qty.is(Status.Loading)).toBe(false);
            expect(under(qty)).toBe(11);
        });

        test("an updater is applied over the server's answer to a post, not over its guess", () => {
            const { request, take } = requests();
            const list = c.channel([] as { text: string }[]);
            const guess = { text: "sending" };
            c.post(list, (c) => {
                c.set(list, (v) => v.concat(guess));
                request(c, "a", (saved: { text: string }) => {
                    c.set(list, (v) => v.map((m) => (m === guess ? saved : m)));
                });
            });
            /** A message pushed by the server while the post is unsettled. */
            c.set(list, (v) => v.concat({ text: "pushed" }));
            expect(c.peek(list).map((m) => m.text)).toEqual(["sending", "pushed"]);
            take("a").ok({ text: "sent" });
            expect(c.peek(list).map((m) => m.text)).toEqual(["sent", "pushed"]);
        });

        test("while a post holds a write, an updater that throws is thrown by the flush, and writes nothing", () => {
            const { request, take } = requests();
            const t = c.channel(1);
            c.post(t, (pc) => { pc.set(t, 2); request(pc, "a"); });
            let caught;
            try {
                c.set(t, () => { throw new Error("upd"); });
            } catch (err) {
                caught = err;
            }
            expect(caught.type).toBe(Defect.Panic);
            expect(caught.error.message).toBe("upd");
            expect(c.peek(t)).toBe(2);
            take("a").ok();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([2, false]);
        });

        test("in one tick with a post: the post's write, its answer and a plain updater all count", () => {
            const t = c.channel("base");
            let ok!: (value: void | PromiseLike<void>) => void;
            c.batch(() => {
                c.post(t, (pc) => {
                    pc.set(t, (v) => v + "+post");
                    pc.suspend((resolve) => { ok = resolve; });
                });
                c.set(t, (v) => v + "+plain");
            });
            expect(c.peek(t)).toBe("base+post+plain");
            ok();
            expect(c.peek(t)).toBe("base+post+plain");
            const n = c.channel(1);
            let answer!: (server: unknown) => void;
            c.post(n, (pc) => {
                pc.set(n, (v) => v + 1);
                pc.suspend((resolve) => {
                    answer = (server: unknown) => {
                        pc.set(n, server);
                        resolve();
                    };
                });
            });
            c.batch(() => {
                answer(100);
                c.set(n, (v) => v + 1);
            });
            expect(c.peek(n)).toBe(101);
        });
    });

    describe("a plain write to a task", () => {
        test("with no post: it is the value at once", () => {
            let runs = 0;
            const t = c.task(() => { runs++; return 1; });
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(t)); });
            c.set(t, 5);
            expect([c.peek(t), runs]).toEqual([5, 1]);
            expect(seen).toEqual([1, 5]);
        });

        test("an updater runs when its write lands, on the value the task holds then", () => {
            const t = c.task(() => 1);
            const log: string[] = [];
            c.batch(() => {
                c.set(t, (v) => { log.push("updater " + v); return v + 1; });
                c.set(t, (v) => { log.push("updater " + v); return v * 10; });
                log.push("after");
            });
            expect(log).toEqual(["after", "updater 1", "updater 2"]);
            expect(c.peek(t)).toBe(20);
        });

        test("each write is a step of its own: a value, an updater and a value, in order", () => {
            const t = c.task(() => 1);
            const seen: number[] = [];
            c.effect((c) => { seen.push(c.get(t)); });
            c.batch(() => {
                c.set(t, 5);
                c.set(t, (v) => v + 1);
                c.set(t, (v) => v * 2);
            });
            expect(c.peek(t)).toBe(12);
            expect(seen).toEqual([1, 12]);
        });

        test("an updater that throws writes nothing, and loses no other write of the tick", () => {
            const t = c.task(() => "base");
            let caught;
            try {
                c.batch(() => {
                    c.set(t, (v) => v + "+a");
                    c.set(t, () => { throw new Error("upd"); });
                    c.set(t, (v) => v + "+b");
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.type).toBe(Defect.Panic);
            expect(caught.error.message).toBe("upd");
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["base+a+b", false]);
        });

        test("an updater that throws at idle is thrown by the flush as a PANIC, and the task keeps its value", () => {
            const t = c.task(() => 0);
            let caught;
            try {
                c.set(t, () => {
                    throw "upd";
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.type).toBe(Defect.Panic);
            expect(caught.error).toBe("upd");
            expect(c.peek(t)).toBe(0);
        });

        /** The write lands when the step ends, so the step's try does not
         *  catch its updater's throw. The error is an unhandled rejection:
         *  the spawn's root is not asked (where it should go is open). */
        test("an updater that throws, written in a step, is not the step's to catch", () => {
            const out = runIsolated(`
                const t = c.task(() => 0);
                const log = [];
                c.root((rc) => {
                    rc.recover((e) => log.push("root " + e.error.message));
                    rc.spawn((c) => {
                        c.suspend(Promise.resolve(), () => {
                            try {
                                c.set(t, () => { throw new Error("upd"); });
                            } catch (e) {
                                log.push("caught " + (e !== null && typeof e === "object" && "error" in e ? e.error.message : e));
                            }
                        });
                    });
                });
                setTimeout(() => console.log(JSON.stringify({ log, rejected, value: c.peek(t) })), 30);
            `);
            expect(out).toEqual({ log: [], rejected: ["upd"], value: 0 });
        });

        test("an updater that writes its own task: the write it makes lands after its own", () => {
            const t = c.task(() => "base");
            c.set(t, (v) => {
                c.set(t, "inner");
                return v + "+outer";
            });
            expect(c.peek(t)).toBe("inner");
            const d = c.task(() => "base");
            c.set(d, (v) => {
                c.dispose(d);
                return v + "+u";
            });
            expect(() => c.peek(d)).toThrow();
        });

        test("to a loading task takes the load's place, and its late answer is dropped", async () => {
            let answer!: (value: number) => void;
            let aborted = false;
            const t = c.task((c) => {
                c.controller().signal.addEventListener("abort", () => { aborted = true; });
                return new Promise<number>((resolve) => { answer = resolve; });
            }, 0);
            expect(t.is(Status.Loading)).toBe(true);
            c.set(t, 5);
            expect([c.peek(t), t.is(Status.Loading), aborted]).toEqual([5, false, true]);
            answer(9);
            await tick();
            expect(c.peek(t)).toBe(5);
        });

        test("to a loading task resumes what waits on it, with the value", async () => {
            const t = c.task(() => new Promise(() => {}), 0);
            let got;
            const r = c.root((c) => {
                c.spawn((c) => {
                    c.suspend(t, (v) => { got = v; });
                });
            });
            await tick();
            c.set(t, 5);
            await tick();
            expect(got).toBe(5);
            c.dispose(r);
        });

        test("to a stale task is its value until the load that was due answers, which gets it as prev", async () => {
            const s = c.signal(1);
            const prevs: unknown[] = [];
            const t = c.task((c, prev) => { prevs.push(prev); return Promise.resolve(c.get(s) * 10); });
            await tick();
            expect(c.peek(t)).toBe(10);
            c.set(s, 2);
            c.set(t, 5);
            expect(prevs.length).toBe(1);
            expect(c.peek(t)).toBe(5);
            expect(t.is(Status.Loading)).toBe(true);
            await tick();
            expect(c.peek(t)).toBe(20);
            expect(prevs).toEqual([void 0, 5]);
        });

        test("to a task that has never run seeds it: its first run gets the write as prev", async () => {
            const prevs: string[] = [];
            const t = c.task((c, prev) => { prevs.push(prev); return Promise.resolve("loaded"); }, "seed", Mode.Lazy);
            c.set(t, "written");
            expect(prevs).toEqual([]);
            expect(c.peek(t)).toBe("written");
            await tick();
            expect(prevs).toEqual(["written"]);
            expect(c.peek(t)).toBe("loaded");
        });

        test("to a failed task replaces the error", async () => {
            const t = c.task(() => Promise.reject(new Error("boom")));
            await tick();
            expect(t.is(Status.Error)).toBe(true);
            c.set(t, "fine");
            expect([t.is(Status.Error), c.peek(t)]).toEqual([false, "fine"]);
        });
    });

    describe("a channel that waiters wait on", () => {
        test("refresh() does nothing to a channel, with posts in flight or without", () => {
            const { request, take } = requests();
            const ch = c.channel("v");
            const seen: ((string | boolean)[])[] = [];
            c.effect((c) => { seen.push([c.get(ch), c.loading(ch)]); });
            // @ts-expect-error: refresh() takes no channel; this pins that it does nothing
            c.refresh(ch);
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual(["v", false]);
            c.post(ch, (c) => {
                c.set(ch, "guess");
                request(c, "a");
            });
            // @ts-expect-error: refresh() takes no channel; this pins that it does nothing
            c.refresh(ch);
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual(["guess", true]);
            take("a").ok();
            // @ts-expect-error: refresh() takes no channel; this pins that it does nothing
            c.refresh(ch);
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual(["guess", false]);
            expect(seen).toEqual([["v", false], ["guess", true], ["guess", false]]);
        });

        test("a spawn that waits on the channel gets the value the posts leave", async () => {
            const { request, take } = requests();
            const t = c.channel(1);
            let got;
            c.post(t, (c) => {
                c.set(t, 2);
                request(c, "a", (answer: number) => { c.set(t, answer); });
            });
            const r = c.root((c) => {
                c.spawn((c) => {
                    c.suspend(t, (v) => { got = v; });
                });
            });
            await tick();
            expect(got).toBe(void 0);
            take("a").ok(3);
            await tick();
            expect(got).toBe(3);
            c.dispose(r);
        });
    });

    describe("a post with steps", () => {
        test("its step gets the answer of its request, which is sent in turn, and its return ends the post", async () => {
            const api = endpoint();
            const qty = c.channel(1);
            const setQty = (c: Post, n: number) => {
                c.set(qty, n);
                c.suspend(() => api(n), (answer) => {
                    c.set(qty, answer);
                });
            };
            c.post(qty, setQty, 2);
            c.post(qty, setQty, 3);
            expect(c.peek(qty)).toBe(3);
            expect(api.args()).toEqual([2]);
            api.calls[0].resolve(2);
            await tick();
            expect(api.args()).toEqual([2, 3]);
            expect(c.peek(qty)).toBe(3);
            api.calls[1].resolve(30);
            await tick();
            expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([30, false]);
        });

        test("that rejects takes its writes back, and the channel holds the error", async () => {
            const api = endpoint();
            const qty = c.channel(1);
            c.post(qty, (c, n) => {
                c.set(qty, n);
                c.suspend(() => api(n), () => {});
            }, 2);
            expect(c.peek(qty)).toBe(2);
            api.calls[0].reject(new Error("offline"));
            await tick();
            expect((c.error(qty)!.error as Error).message).toBe("offline");
            expect(under(qty)).toBe(1);
        });

        test("a promise passed to suspend with a step is sent already, and its answer is taken in turn", async () => {
            const api = endpoint();
            const list = c.channel("");
            const steps: string[] = [];
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                c.suspend(api(item), () => { steps.push(item); });
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            expect(api.args()).toEqual(["a", "b"]);
            api.calls[1].resolve();
            await tick();
            expect(steps).toEqual([]);
            expect(c.peek(list)).toBe("ab");
            expect(list.is(Status.Loading)).toBe(true);
            api.calls[0].resolve();
            await tick();
            expect(steps).toEqual(["a", "b"]);
            expect([c.peek(list), list.is(Status.Loading)]).toEqual(["ab", false]);
        });

        test("a promise it returns is sent already, in no order", async () => {
            const api = endpoint();
            const list = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(list, (v) => v + item);
                return api(item);
            };
            c.post(list, add, "a");
            c.post(list, add, "b");
            expect(api.args()).toEqual(["a", "b"]);
            api.calls[0].resolve();
            await tick();
            /** The older one settled while the newer is unsettled. */
            expect([c.peek(list), list.is(Status.Loading)]).toEqual(["ab", true]);
            api.calls[1].resolve();
            await tick();
            expect([c.peek(list), list.is(Status.Loading)]).toEqual(["ab", false]);
        });

        test("a fn that returns a promise ends with it", async () => {
            const api = endpoint();
            const qty = c.channel(1);
            c.post(qty, (c, n) => {
                c.set(qty, n);
                return api(n).then((answer) => { c.set(qty, answer); });
            }, 2);
            expect(c.peek(qty)).toBe(2);
            api.calls[0].resolve(7);
            await tick();
            expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([7, false]);
        });

        test("a step's writes land together", async () => {
            const api = endpoint();
            const a = c.channel(1);
            const b = c.signal(1);
            const seen: ((number | boolean)[])[] = [];
            c.effect((c) => { seen.push([c.get(a), c.get(b), c.loading(a)]); });
            c.post(a, (c) => {
                c.suspend(() => api(), () => {
                    c.set(a, 2);
                    c.set(b, 2);
                });
            });
            api.calls[0].resolve();
            await tick();
            expect(seen).toEqual([[1, 1, false], [1, 1, true], [2, 2, false]]);
        });

        test("two requests in sequence: the second is not sent if the first fails", async () => {
            const first = endpoint();
            const second = endpoint();
            const from = c.channel("x");
            c.post(from, (c) => {
                c.set(from, "");
                c.suspend(() => first(), () => {
                    c.suspend(() => second());
                });
            });
            expect(c.peek(from)).toBe("");
            first.calls[0].reject(new Error("no"));
            await tick();
            expect(second.calls.length).toBe(0);
            expect((c.error(from)!.error as Error).message).toBe("no");
            expect(under(from)).toBe("x");
        });

        test("two requests in sequence: its writes show until both are done", async () => {
            const first = endpoint();
            const second = endpoint();
            const t = c.channel("");
            c.post(t, (c) => {
                c.set(t, "guess");
                c.suspend(() => first(), () => {
                    c.suspend(() => second(), () => {});
                });
            });
            first.calls[0].resolve();
            await tick();
            expect(second.calls.length).toBe(1);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["guess", true]);
            second.calls[0].resolve();
            await tick();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["guess", false]);
        });
    });

    describe("errors", () => {
        test("an updater that throws is skipped, and its error is thrown by the flush", () => {
            const { request, take } = requests();
            const t = c.channel(1);
            let caught;
            try {
                c.post(t, (c) => {
                    c.set(t, () => { throw new Error("bad updater"); });
                    request(c, "a");
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.error.message).toBe("bad updater");
            expect(c.peek(t)).toBe(1);
            try {
                take("a").ok();
            } catch (err) { /* the updater throws again when the log folds */ }
            expect(c.peek(t)).toBe(1);
        });

        /** A post has no c.fatal(): an owner's, closed over, ends the
         *  owner's tree. UNWIND is no failure of the post: its writes are
         *  taken back, and the channel keeps no error. */
        test("c.fatal() in a post's fn throws the FATAL to the creator, and the channel never sees the post", () => {
            const ch = c.channel(1);
            const seen: ((number | boolean)[])[] = [];
            const view = c.root((r) => {
                r.effect((c) => {
                    seen.push([c.get(ch), c.loading(ch), c.error(ch) !== null]);
                });
            });
            let after = false;
            let caught = null;
            try {
                c.root((r) => {
                    r.post(ch, (c) => {
                        c.set(ch, 2);
                        r.fatal("in fn");
                        after = true;
                    });
                });
            } catch (err) {
                caught = err;
            }
            expect(caught instanceof Defect).toBe(true);
            expect(caught.type).toBe(Defect.Fatal);
            expect(caught.error).toBe("in fn");
            expect(after).toBe(false);
            expect(c.peek(ch)).toBe(1);
            expect(ch.is(Status.Loading)).toBe(false);
            expect(ch.is(Status.Error)).toBe(false);
            expect(seen).toEqual([[1, false, false]]);
            c.dispose(view);
        });

        test("c.fatal() in a post's step throws the FATAL to resolve()'s caller, tears the tree down, and takes the post's writes back", () => {
            const ch = c.channel(1);
            const seen: ((number | boolean)[] | string)[] = [];
            const view = c.root((r) => {
                r.effect((c) => {
                    seen.push([c.get(ch), c.loading(ch), c.error(ch) !== null]);
                });
            });
            let resolve!: (value: number) => void;
            const tree = c.root((r) => {
                r.effect((c) => {
                    c.cleanup(() => seen.push("cleanup"));
                });
                r.post(ch, (c) => {
                    c.set(ch, 2);
                    c.suspend<number>((res) => {
                        resolve = res;
                    }, (v) => {
                        c.set(ch, v);
                        r.fatal("in step");
                        seen.push("after");
                    });
                });
            });
            expect(seen).toEqual([[1, false, false], [2, true, false]]);
            let caught = null;
            try {
                resolve(3);
            } catch (err) {
                caught = err;
            }
            expect(caught instanceof Defect).toBe(true);
            expect(caught.type).toBe(Defect.Fatal);
            expect(caught.error).toBe("in step");
            expect(tree.is(Status.Disposed)).toBe(true);
            expect(c.peek(ch)).toBe(1);
            expect(ch.is(Status.Loading)).toBe(false);
            expect(ch.is(Status.Error)).toBe(false);
            expect(seen).toEqual([[1, false, false], [2, true, false], "cleanup", [1, false, false]]);
            c.dispose(view);
        });

        test("c.fatal() in a post's request ends the post as no failure: the channel keeps no error", () => {
            const ch = c.channel(1);
            let caught = null;
            try {
                c.root((r) => {
                    r.post(ch, (c) => {
                        c.set(ch, 2);
                        c.suspend(() => {
                            r.fatal("in request");
                        });
                    });
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.type).toBe(Defect.Fatal);
            expect(caught.error).toBe("in request");
            expect(c.peek(ch)).toBe(1);
            expect(ch.is(Status.Loading)).toBe(false);
            expect(ch.is(Status.Error)).toBe(false);
        });
    });

    describe("edges", () => {
        test("a write to a signal in a post is a plain write: a failure does not undo it", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            const s = c.signal(1);
            c.post(ch, (c) => {
                c.set(s, 2);
                request(c, "a");
            });
            take("a").fail(new Error("no"));
            expect(c.peek(s)).toBe(2);
            expect(ch.is(Status.Error)).toBe(true);
        });

        test("a write to another channel in a post is a plain write: a failure does not undo it", () => {
            const { request, take } = requests();
            const ch = c.channel(1);
            const other = c.channel(1);
            c.post(ch, (c) => {
                c.set(ch, 2);
                c.set(other, 2);
                request(c, "a");
            });
            expect([other.is(Status.Loading), c.peek(other)]).toEqual([false, 2]);
            take("a").fail(new Error("no"));
            expect([c.peek(other), other.is(Status.Error)]).toEqual([2, false]);
        });

        test("a post made in a root goes on after the root is disposed", () => {
            const { request, take } = requests();
            const t = c.channel(1);
            const r = c.root((c) => {
                c.post(t, (c) => {
                    c.set(t, 2);
                    request(c, "a", (answer: number) => { c.set(t, answer); });
                });
            });
            c.dispose(r);
            take("a").ok(3);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([3, false]);
        });

        test("a channel disposed while a post is unsettled is left alone, and the post's other writes land", () => {
            const { request, take } = requests();
            const t = c.channel(1);
            const s = c.signal(1);
            c.post(t, (c) => {
                c.set(t, 2);
                request(c, "a", () => {
                    c.set(t, 3);
                    c.set(s, 3);
                });
            });
            c.dispose(t);
            take("a").ok();
            expect(c.peek(s)).toBe(3);
        });

        test("a channel disposed while a post that will fail is unsettled is left alone", () => {
            const { request, take } = requests();
            const t = c.channel(1);
            c.post(t, (c) => {
                c.set(t, 2);
                request(c, "a");
            });
            c.dispose(t);
            expect(() => take("a").fail(new Error("no"))).not.toThrow();
        });

        test("once a post is over, its context writes as from outside", () => {
            const t = c.channel(1);
            let kept!: Post;
            // oxlint-disable-next-line anod/no-context-escape -- what an ended post's kept context does
            c.post(t, (c) => { kept = c; });
            kept.set(t, 5);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([5, false]);
        });

        test("outside its fn and steps, a write through a waiting post's context lands at once", async () => {
            const t = c.channel(1);
            let listener!: () => void;
            c.post(t, (c) => {
                listener = () => c.set(t, 3);
                c.set(t, 2);
                c.suspend(() => {}, () => {});
            });
            await tick();
            listener();
            expect(c.peek(t)).toBe(3);
        });

        test("a write its context makes after resolve(), in the same batch, is a plain write", () => {
            const t = c.channel(1);
            let finish!: () => void;
            c.post(t, (c) => {
                c.set(t, 2);
                c.suspend((resolve) => {
                    finish = () => {
                        resolve();
                        c.set(t, 3);
                    };
                });
            });
            c.batch(() => { finish(); });
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([3, false]);
        });

        test("version() numbers the posts in the order they start", () => {
            const ch = c.channel(0);
            const versions: number[] = [];
            c.post(ch, (c) => { versions.push(c.version()); });
            c.post(ch, (c) => { versions.push(c.version()); });
            expect(versions[1]).toBe(versions[0] + 1);
        });

        test("a post in a batch runs at once, and its writes land with the batch", () => {
            const t = c.channel(1);
            const s = c.signal(1);
            const seen: number[][] = [];
            c.effect((c) => { seen.push([c.get(t), c.get(s)]); });
            c.batch(() => {
                c.set(s, 2);
                c.post(t, (c) => { c.set(t, 2); });
            });
            expect(seen).toEqual([[1, 1], [2, 2]]);
        });

        test("a post with a request and no write sends at once, and the channel loads until it settles", () => {
            const { request, sent, take } = requests();
            const ch = c.channel(1);
            const seen: ((number | boolean)[])[] = [];
            c.effect((c) => { seen.push([c.get(ch), c.loading(ch)]); });
            c.post(ch, (c) => { request(c, "ping"); });
            expect(sent).toEqual(["ping"]);
            expect(ch.is(Status.Loading)).toBe(true);
            take("ping").ok();
            expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([1, false]);
            expect(seen).toEqual([[1, false], [1, true], [1, false]]);
        });

        test("a guess written twice by one post in one tick keeps both, in order", () => {
            const { request, take } = requests();
            const t = c.channel("");
            c.post(t, (c) => {
                c.set(t, (v) => v + "a");
                c.set(t, (v) => v + "b");
                request(c, "x");
            });
            expect(c.peek(t)).toBe("ab");
            take("x").ok();
            expect(c.peek(t)).toBe("ab");
        });
    });

    describe("found by the break-it round", () => {
        test("a channel disposed while posts wait behind it: they are sent", async () => {
            const t = c.channel(1);
            const u = c.signal(10);
            const sent: string[] = [];
            let answerA!: (value: void | PromiseLike<void>) => void;
            c.post(t, (c) => {
                c.set(t, 2);
                c.suspend((resolve) => { sent.push("a"); answerA = resolve; });
            });
            c.post(t, (c) => {
                c.set(t, 3);
                c.set(u, 11);
                c.suspend((resolve) => { sent.push("b"); resolve(); });
            });
            expect(sent).toEqual(["a"]);
            c.dispose(t);
            expect(sent).toEqual(["a", "b"]);
            expect(c.peek(u)).toBe(11);
            answerA();
        });

        test("an updater that throws is thrown once, not by every later flush", () => {
            const t = c.channel(1);
            let done!: (value: void | PromiseLike<void>) => void;
            const attempt = (fn: () => void) => {
                try {
                    fn();
                    return "ok";
                } catch (err) {
                    return "threw " + (err as Defect<Error>).error.message;
                }
            };
            expect(attempt(() => c.post(t, (pc) => {
                pc.set(t, () => { throw new Error("upd"); });
                pc.suspend((resolve) => { done = resolve; });
            }))).toBe("threw upd");
            expect(attempt(() => c.post(t, (pc) => {
                pc.set(t, (n) => n + 1);
                pc.suspend((resolve) => { resolve(); });
            }))).toBe("ok");
            expect(attempt(() => done())).toBe("ok");
            expect(c.peek(t)).toBe(2);
        });

        test("a reader that throws does not fail a post whose step is about to send", async () => {
            const t = c.channel(1);
            let bad = false, answer1!: (value: void | PromiseLike<void>) => void;
            const sent: string[] = [], readerErrors: string[] = [];
            const readers = c.root((c) => {
                c.recover((err) => { readerErrors.push((err.error as Error).message); });
                c.effect((c) => {
                    c.get(t);
                    if (bad) {
                        throw new Error("reader");
                    }
                });
            });
            c.post(t, (pc) => {
                pc.set(t, 2);
                pc.suspend(() => new Promise<void>((resolve) => { sent.push("r1"); answer1 = resolve; }), () => {
                    bad = true;
                    pc.set(t, 3);
                    pc.suspend(() => { sent.push("r2"); return Promise.resolve(); }, () => {});
                });
            });
            answer1();
            await tick();
            expect(sent).toEqual(["r1", "r2"]);
            expect(readerErrors).toEqual(["reader"]);
            expect([c.peek(t), t.is(Status.Error), t.is(Status.Loading)]).toEqual([3, false, false]);
            c.dispose(readers);
        });

        test("an unhandled reader error at a post's suspend is an unhandled rejection, not the post's failure", () => {
            const out = runIsolated(`
                const t = c.channel(1);
                let bad = false, answer1;
                const sent = [];
                c.effect((c) => {
                    c.get(t);
                    if (bad) {
                        throw new Error("reader");
                    }
                });
                c.post(t, (pc) => {
                    pc.set(t, 2);
                    pc.suspend(() => new Promise((resolve) => { sent.push("r1"); answer1 = resolve; }), () => {
                        bad = true;
                        pc.set(t, 3);
                        pc.suspend(() => { sent.push("r2"); return Promise.resolve(); }, () => {});
                    });
                });
                answer1();
                setTimeout(() => console.log(JSON.stringify({ sent, rejected, failed: t.is(Status.Error), value: c.peek(t) })), 30);
            `);
            expect(out).toEqual({ sent: ["r1", "r2"], rejected: ["reader"], failed: false, value: 3 });
        });

        test("a failed post's error is on its channel before the next request is sent", () => {
            const a = c.channel("a0");
            let fail!: (error?: unknown) => void, payload;
            c.post(a, (pc) => {
                pc.set(a, "a1");
                pc.suspend((_, reject) => { fail = reject; });
            });
            c.post(a, (pc) => {
                pc.set(a, (v) => v + "+x");
                pc.suspend((resolve) => {
                    payload = [a.is(Status.Error), (c.error(a)!.error as Error).message, c.peek(a)];
                    resolve();
                });
            });
            fail(new Error("no"));
            expect(payload).toEqual([true, "no", "a0+x"]);
            expect(under(a)).toBe("a0+x");
        });

        test("a plain write made after a post's write, outside any run, lands after it", () => {
            /** Changed 2026-11-29: a context is for the code in its fn:
             *  the post's write is made by a listener its fn defines. */
            const t = c.channel("base");
            let write!: () => void, done!: (value: void | PromiseLike<void>) => void;
            c.post(t, (c) => {
                write = () => c.set(t, "post-write");
                c.suspend((resolve) => { done = resolve; });
            });
            write();
            c.set(t, "plain-write");
            expect(c.peek(t)).toBe("plain-write");
            done();
            expect(c.peek(t)).toBe("plain-write");
        });
    });

    describe("nothing a post or a task write runs sees half a batch", () => {
        const graph = () => {
            const s = c.signal(1), s2 = c.signal(10);
            const saw: string[] = [];
            const x = c.compute((c) => { const v = c.get(s) + "," + c.get(s2); saw.push(v); return v; });
            const rr = c.compute((c) => "rr(" + c.get(x) + ")");
            saw.length = 0;
            return { s, s2, saw, x, rr };
        };

        test("a request is sent once every write of its batch has landed", () => {
            const { s, s2, saw, rr } = graph();
            const t = c.channel("base");
            let payload;
            c.batch(() => {
                c.set(s, 2);
                c.post(t, (pc) => {
                    pc.set(t, "guess");
                    pc.suspend(() => { payload = c.peek(rr); });
                });
                c.set(s2, 20);
            });
            expect(payload).toBe("rr(2,20)");
            expect(saw).toEqual(["2,20"]);
            expect(c.peek(rr)).toBe("rr(2,20)");
        });

        test("a waiter resumed by a write to a loading task reads the whole batch", () => {
            const { s, s2, saw, x, rr } = graph();
            const t = c.task(() => new Promise(() => {}), "seed");
            const w = c.task((c) => {
                const r = c.get(rr);
                c.suspend(t, (v) => v + "/" + r);
            }, void 0, Mode.Eager);
            saw.length = 0;
            c.batch(() => {
                c.set(s, 2);
                c.set(t, "written");
                c.set(s2, 20);
            });
            expect(saw).toEqual(["2,20"]);
            expect([c.peek(x), c.peek(rr), c.peek(w)]).toEqual(["2,20", "rr(2,20)", "written/rr(2,20)"]);
        });

        test("the cleanups of a load that a write takes the place of read the whole batch", () => {
            const { s, s2 } = graph();
            const seen: string[] = [];
            const t = c.task((c) => {
                c.cleanup(() => { seen.push(c.peek(s) + "/" + c.peek(s2)); });
                return new Promise(() => {});
            }, "seed");
            c.batch(() => {
                c.set(s, 2);
                c.set(t, "written");
                c.set(s2, 20);
            });
            expect(seen).toEqual(["2/20"]);
        });

        test("a request made before the post's write in one fn still takes its turn on that channel", () => {
            const t = c.channel("base");
            const sent: string[] = [];
            let first!: (value: void | PromiseLike<void>) => void;
            c.post(t, (pc) => {
                pc.set(t, (v) => v + "+e");
                pc.suspend((resolve) => { sent.push("E"); first = resolve; });
            });
            c.post(t, (pc) => {
                pc.suspend((resolve) => { sent.push("P"); resolve(); });
                pc.set(t, (v) => v + "+p");
            });
            expect(sent).toEqual(["E"]);
            expect(c.peek(t)).toBe("base+e+p");
            first();
            expect(sent).toEqual(["E", "P"]);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["base+e+p", false]);
        });
    });

    describe("steps that wait for the tick's writes", () => {
        test("two requests that read a compute, around a write to a channel it reads: the compute ends up right", () => {
            const s = c.signal(1);
            const b = c.channel("b0");
            const ch = c.channel(0);
            const x = c.compute((c) => c.get(s) + "," + c.get(b));
            const rr = c.compute((c) => "rr(" + c.get(x) + ")");
            const seen: string[] = [];
            const r = c.root((c) => { c.effect((c) => { seen.push(c.get(rr)); }); });
            c.batch(() => {
                c.set(s, 2);
                c.post(ch, (pc) => { pc.suspend((resolve) => { c.peek(rr); resolve(); }); });
                c.set(b, "b1");
                c.post(ch, (pc) => { pc.suspend((resolve) => { c.peek(rr); resolve(); }); });
            });
            expect([c.peek(x), c.peek(rr)]).toEqual(["2,b1", "rr(2,b1)"]);
            expect(seen[seen.length - 1]).toBe("rr(2,b1)");
            c.dispose(r);
        });

        test("a post's write lands in the place it started, under a plain write made since, before and after it settles", () => {
            const t = c.channel("base");
            let ok!: (value: void | PromiseLike<void>) => void;
            /** The plain write goes through the c of the root that posts. */
            const r = c.root((rc) => {
                rc.post(t, (pc) => {
                    pc.suspend((resolve) => { ok = resolve; });
                    rc.set(t, "plain");
                    pc.set(t, (v) => v + "+a");
                });
            });
            expect(c.peek(t)).toBe("plain");
            ok();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["plain", false]);
            c.dispose(r);
        });

        test("a write made before the load is answered, in one batch, takes the load's place", () => {
            let done!: (value: string) => void;
            const t = c.task((c) => { c.suspend((resolve) => { done = resolve; }); }, "seed");
            let got;
            const w = c.task((c) => { c.suspend(t, (v) => { got = v; return v; }); });
            c.batch(() => {
                c.set(t, "written");
                done("answer");
            });
            expect([got, c.peek(t), c.peek(w)]).toEqual(["written", "written", "written"]);
        });

        test("an answer made before a write, in one batch: the write's updater gets the answer", () => {
            let done!: (value: string) => void;
            const t = c.task((c) => { c.suspend((resolve) => { done = resolve; }); }, "seed");
            c.batch(() => {
                done("answer");
                c.set(t, (v) => v + "+u");
            });
            expect(c.peek(t)).toBe("answer+u");
        });

        test("what a request writes has landed when the next step runs", () => {
            const s = c.signal(1);
            const ch = c.channel(0);
            const t = c.task(() => new Promise(() => {}), "seed");
            let saw;
            const w = c.task((c) => { c.suspend(t, (v) => { saw = "t=" + v + ", s=" + c.peek(s); return v; }); });
            c.post(ch, (pc) => {
                pc.suspend((resolve) => {
                    c.set(s, 2);
                    c.set(t, "written");
                    resolve();
                });
            });
            expect(saw).toBe("t=written, s=2");
            expect(c.peek(w)).toBe("written");
        });

        test("a request that posts again without end is stopped as a cycle", () => {
            const ch = c.channel(0);
            let posts = 0;
            const again = (pc: Post) => {
                posts++;
                pc.suspend((resolve) => {
                    resolve();
                    c.post(ch, again);
                });
            };
            let caught;
            try {
                c.post(ch, again);
            } catch (err) {
                caught = err;
            }
            expect(String(caught.error.message)).toBe("Cycle detected");
            expect(posts).toBeGreaterThan(1000);
            /** The queue is clean: a later write and a later post work. */
            const t = c.channel(1);
            c.set(t, 2);
            let sent = false;
            c.post(t, (pc) => {
                pc.set(t, 3);
                pc.suspend((resolve) => { sent = true; resolve(); });
            });
            expect([c.peek(t), sent, t.is(Status.Loading)]).toEqual([3, true, false]);
        });

        test("a batch may hold any number of channel writes: only steps that queue steps count as a cycle", () => {
            const rows = c.channel(0);
            const u = c.channel("ubase");
            let done!: (value: string) => void, ok!: (value: void | PromiseLike<void>) => void;
            const l = c.task((c) => { c.suspend((resolve) => { done = resolve; }); }, "lseed");
            c.post(u, (pc) => {
                pc.set(u, "guess");
                pc.suspend((resolve) => { ok = resolve; });
            });
            c.batch(() => {
                for (let i = 0; i < 100001; i++) {
                    c.set(rows, (n) => n + 1);
                }
                ok();
                done("answer");
                c.set(rows, (n) => n + 1);
            });
            expect(c.peek(rows)).toBe(100002);
            expect([c.peek(u), u.is(Status.Loading), c.peek(l), l.is(Status.Loading)]).toEqual(["guess", false, "answer", false]);
        });

        test("a long chain of posts that each start the next is no cycle", () => {
            const t = c.channel(0);
            let left = 20000;
            const next = (pc: Post) => {
                pc.set(t, (n) => n + 1);
                pc.suspend((resolve) => {
                    resolve();
                    if (--left > 0) {
                        c.post(t, next);
                    }
                });
            };
            c.post(t, next);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([20000, false]);
        });

        test("an updater of a settling post and a waiter of another channel settled with it: a compute both pull ends up right", () => {
            const s = c.signal(1);
            const t1 = c.channel("b1");
            const t2 = c.channel("b2");
            const m = c.compute((c) => c.get(t2) + (c.loading(t2) ? "(loading)" : ""));
            const rr = c.compute((c) => "rr(" + c.get(s) + "," + c.get(m) + ")");
            let armed = false, ok1!: (value: void | PromiseLike<void>) => void, ok2!: (value: void | PromiseLike<void>) => void;
            c.post(t1, (pc) => {
                pc.set(t1, (v) => {
                    if (armed) {
                        c.peek(rr);
                    }
                    return v + "+p";
                });
                pc.suspend((resolve) => { ok1 = resolve; });
            });
            c.post(t2, (pc) => {
                pc.set(t2, "g2");
                pc.suspend((resolve) => { ok2 = resolve; });
            });
            /** A younger post keeps the first channel's log open, so the settled front folds. */
            c.post(t1, (pc) => {
                pc.set(t1, "q");
                pc.suspend(() => {});
            });
            const w = c.task((c) => { c.suspend(t2, (v) => { c.peek(rr); return v; }); });
            c.peek(rr);
            armed = true;
            c.batch(() => {
                c.set(s, 2);
                ok1();
                ok2();
            });
            expect([c.peek(m), c.peek(rr), c.peek(w)]).toEqual(["g2", "rr(2,g2)", "g2"]);
        });

        test("after a flush stopped as a cycle, channel writes and posts still work", () => {
            const s = c.signal(0);
            const t = c.channel("base");
            const other = c.channel("o");
            const r = c.root((c) => {
                c.effect((c) => {
                    const v = c.get(s);
                    if (v > 0 && v < 200001) {
                        c.set(t, "w" + v);
                        c.set(s, v + 1);
                    }
                });
            });
            let caught;
            try {
                c.set(s, 1);
            } catch (err) {
                caught = err;
            }
            expect(String(caught.error.message)).toBe("Cycle detected");
            c.dispose(r);
            c.set(other, "o2");
            expect(c.peek(other)).toBe("o2");
            let sent = false;
            c.post(other, (pc) => {
                pc.set(other, "g");
                pc.suspend((resolve) => { sent = true; resolve(); });
            });
            expect([c.peek(other), sent, other.is(Status.Loading)]).toEqual(["g", true, false]);
        });
    });

    describeSrc("engine state", () => {
        test("a settled log leaves nothing behind", () => {
            const { request, take } = requests();
            const t = c.channel(1);
            let post!: Post;
            c.post(t, (c) => {
                // oxlint-disable-next-line anod/no-context-escape -- inspects what a settled post keeps
                post = c;
                c.set(t, 2);
                request(c, "a");
            });
            /** Its place, entered when its fn returned, and its write. */
            expect(t._log.length).toBe(5);
            take("a").ok();
            expect(t._log).toBe(null);
            expect(post._target).toBe(null);
            /** REGRET: no request left to send. */
            expect(post._send).toEqual({});
            expect(post._resolve).toBe(null);
            expect(post._pending).toBe(null);
        });

        test("settled writes fold into the first slot of the log", () => {
            const { request, take } = requests();
            const t = c.channel("");
            const add = (c: Post, item: string) => {
                c.set(t, (v) => v + item);
                request(c, item);
            };
            c.post(t, add, "a");
            c.post(t, add, "b");
            c.post(t, add, "c");
            expect(t._log.length).toBe(13);
            take("a").ok();
            expect(t._log[0]).toBe("a");
            expect(t._log.length).toBe(9);
        });
    });
});

describe("a post's request that is a value", () => {
    test("null and undefined are answers too", async () => {
        const ch = c.channel(0);
        const got: (null | undefined)[] = [];
        c.post(ch, (p) => {
            p.suspend(null, (v) => {
                got.push(v);
                p.suspend(void 0, (w) => {
                    got.push(w);
                });
            });
        });
        for (let i = 0; i < 20; i++) {
            await Promise.resolve();
        }
        expect(got).toEqual([null, void 0]);
    });
});

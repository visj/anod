import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";

/* c.post(fn, arg): a write that takes time. What it writes to a task  */
/* is shown at once, kept when the post settles, dropped if it fails.  */
/* -------------------------------------------------------------------- */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Runs body in its own process, where an unhandled rejection can be
 *  recorded, and parses the JSON it prints. */
function runIsolated(body) {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script =
        `import { root, signal, c } from ${JSON.stringify(src)};\n` +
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
function endpoint() {
    const calls = [];
    const api = (arg) => new Promise((resolve, reject) => {
        calls.push({ arg, resolve, reject });
    });
    api.calls = calls;
    api.args = () => calls.map((call) => call.arg);
    return api;
}

/** A post in the callback form: the request waits for the test. */
function requests() {
    const open = [];
    const sent = [];
    const request = (c, tag, onAnswer) => {
        c.suspend((resolve, reject) => {
            sent.push(tag);
            open.push({
                tag,
                ok(answer) {
                    if (onAnswer) {
                        onAnswer(answer);
                    }
                    resolve();
                },
                fail(err) {
                    reject(err);
                },
            });
        });
    };
    const take = (tag) => {
        const i = open.findIndex((r) => r.tag === tag);
        return open.splice(i, 1)[0];
    };
    return { request, sent, take };
}

describe("c.post()", () => {
    describe("a post with no request", () => {
        test("writes its values as plain writes, in one tick", () => {
            const a = c.task(() => 1);
            const b = c.task(() => 2);
            const seen = [];
            c.effect((c) => { seen.push([c.get(a), c.get(b)]); });
            c.post((c, n) => {
                c.set(a, n);
                c.set(b, n + 1);
            }, 10);
            expect(seen).toEqual([[1, 2], [10, 11]]);
            expect([a.is(Status.Loading), b.is(Status.Loading)]).toEqual([false, false]);
        });

        test("passes its arg, and a context with set, suspend, post and version", () => {
            let got;
            c.post((c, arg) => {
                got = [arg, typeof c.set, typeof c.suspend, typeof c.post, typeof c.version()];
            }, "arg");
            expect(got).toEqual(["arg", "function", "function", "function", "number"]);
        });

        test("that throws writes nothing, and throws to the caller of c.post()", () => {
            const a = c.task(() => 1);
            let caught;
            try {
                c.post((c) => {
                    c.set(a, 2);
                    throw new Error("boom");
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.type).toBe(Defect.Panic);
            expect(caught.error.message).toBe("boom");
            expect(c.peek(a)).toBe(1);
            expect(a.is(Status.Loading)).toBe(false);
        });

        test("writes a signal and a compute as any run does", () => {
            const s = signal(1);
            const d = c.compute(() => 1);
            c.post((c) => {
                c.set(s, 2);
                c.set(d, 3);
            });
            expect([c.peek(s), c.peek(d)]).toEqual([2, 3]);
        });
    });

    describe("a post with a request", () => {
        test("shows its write at once, and the task is loading until it settles", () => {
            const { request, sent, take } = requests();
            const qty = c.task(() => 1);
            c.post((c, n) => {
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

        test("does not run the task's fn, before or after", () => {
            const { request, take } = requests();
            let runs = 0;
            const qty = c.task(() => { runs++; return 1; });
            c.post((c) => {
                c.set(qty, 2);
                request(c, "a");
            });
            take("a").ok();
            expect([c.peek(qty), runs]).toEqual([2, 1]);
        });

        test("a reader runs for the write, and once more when loading ends", () => {
            const { request, take } = requests();
            const qty = c.task(() => 1);
            const seen = [];
            c.effect((c) => { seen.push([c.get(qty), c.loading(qty)]); });
            c.post((c) => {
                c.set(qty, 2);
                request(c, "a");
            });
            expect(seen).toEqual([[1, false], [2, true]]);
            take("a").ok();
            expect(seen).toEqual([[1, false], [2, true], [2, false]]);
        });

        test("that fails takes its write back", () => {
            const { request, take } = requests();
            const qty = c.task(() => 1);
            const seen = [];
            c.effect((c) => { seen.push(c.get(qty)); });
            c.post((c) => {
                c.set(qty, 2);
                request(c, "a");
            });
            let caught;
            try {
                take("a").fail(new Error("offline"));
            } catch (err) {
                caught = err;
            }
            expect(caught.error.message).toBe("offline");
            expect(c.peek(qty)).toBe(1);
            expect(qty.is(Status.Loading)).toBe(false);
            expect(seen[seen.length - 1]).toBe(1);
        });

        test("the server's answer and the settle reach a reader in one run", () => {
            const { request, take } = requests();
            const qty = c.task(() => 1);
            const total = c.task(() => 100);
            const seen = [];
            c.effect((c) => { seen.push([c.get(qty), c.get(total)]); });
            c.post((c) => {
                c.set(qty, 4);
                request(c, "a", (answer) => {
                    c.set(qty, answer.qty);
                    c.set(total, answer.total);
                });
            });
            expect(seen).toEqual([[1, 100], [4, 100]]);
            take("a").ok({ qty: 3, total: 300 });
            expect(seen).toEqual([[1, 100], [4, 100], [3, 300]]);
        });

        test("a request that throws fails the post", () => {
            const qty = c.task(() => 1);
            let caught;
            try {
                c.post((c) => {
                    c.set(qty, 2);
                    c.suspend(() => { throw new Error("bad request"); });
                });
            } catch (err) {
                caught = err;
            }
            expect(caught.error.message).toBe("bad request");
            expect(c.peek(qty)).toBe(1);
        });

        test("a request that returns a promise is adopted", async () => {
            const api = endpoint();
            const qty = c.task(() => 1);
            c.post((c, n) => {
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
            const qty = c.task(() => 1);
            let res, rej;
            c.post((c) => {
                c.set(qty, 2);
                c.suspend((resolve, reject) => { res = resolve; rej = reject; });
            });
            res();
            res();
            rej(new Error("late"));
            expect(c.peek(qty)).toBe(2);
        });

        test("a second suspend while the request is open throws", () => {
            let caught;
            try {
                c.post((c) => {
                    c.suspend(() => {});
                    c.suspend(() => {});
                });
            } catch (err) {
                caught = err;
            }
            expect(String(caught.error.message)).toContain("suspend");
        });
    });

    describe("several posts on one task", () => {
        test("the cart: three clicks, the second fails, the server clamps the third", () => {
            const { request, sent, take } = requests();
            const qty = c.task(() => 1);
            const seen = [];
            c.effect((c) => { seen.push(c.get(qty)); });
            const setQty = (c, n) => {
                c.set(qty, n);
                request(c, n, (answer) => { c.set(qty, answer); });
            };
            c.post(setQty, 2);
            c.post(setQty, 3);
            c.post(setQty, 4);
            expect(c.peek(qty)).toBe(4);
            expect(sent).toEqual([2]);
            take(2).ok(2);
            expect(c.peek(qty)).toBe(4);
            expect(sent).toEqual([2, 3]);
            try {
                take(3).fail(new Error("offline"));
            } catch (err) { /* thrown to the caller of reject */ }
            expect(c.peek(qty)).toBe(4);
            expect(sent).toEqual([2, 3, 4]);
            take(4).ok(3);
            expect(c.peek(qty)).toBe(3);
            expect(qty.is(Status.Loading)).toBe(false);
            /** The shown value never went back, until the server's own correction. */
            expect(seen).toEqual([1, 2, 3, 4, 3]);
        });

        test("requests go one at a time, in the order the posts started", () => {
            const { request, sent, take } = requests();
            const list = c.task(() => "");
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                request(c, item);
            };
            c.post(add, "a");
            c.post(add, "b");
            c.post(add, "c");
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
            const list = c.task(() => "");
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                request(c, item);
            };
            c.post(add, "a");
            c.post(add, "b");
            c.post(add, "c");
            try {
                take("a").fail(new Error("no"));
            } catch (err) { /* thrown to the caller of reject */ }
            expect(c.peek(list)).toBe("bc");
            take("b").ok();
            take("c").ok();
            expect(c.peek(list)).toBe("bc");
        });

        test("an answer lands at its own post's place, under the later writes", () => {
            const { request, take } = requests();
            const list = c.task(() => "");
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                request(c, item, (saved) => {
                    c.set(list, (v) => v.replace(item, saved));
                });
            };
            c.post(add, "a");
            c.post(add, "b");
            take("a").ok("A");
            expect(c.peek(list)).toBe("Ab");
            take("b").ok("B");
            expect(c.peek(list)).toBe("AB");
        });

        test("a full value in an answer does not hide the writes after it", () => {
            const { request, take } = requests();
            const list = c.task(() => "");
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                request(c, item, (full) => { c.set(list, full); });
            };
            c.post(add, "a");
            c.post(add, "b");
            take("a").ok("[a]");
            expect(c.peek(list)).toBe("[a]b");
            take("b").ok("[a][b]");
            expect(c.peek(list)).toBe("[a][b]");
        });

        test("a confirmed write runs no reader for its value", () => {
            const { request, take } = requests();
            const list = c.task(() => "");
            let runs = 0;
            c.compute((c) => { runs++; return c.get(list); }, void 0, 0);
            const d = c.compute((c) => { runs++; return c.get(list).length; });
            c.effect((c) => { c.get(d); });
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                request(c, item);
            };
            c.post(add, "a");
            c.post(add, "b");
            const before = runs;
            take("a").ok();
            /** The first post settled, the second still shows: nothing changed. */
            expect(runs).toBe(before);
            expect(c.peek(list)).toBe("ab");
        });

        test("posts on different tasks send at once", () => {
            const { request, sent } = requests();
            const a = c.task(() => 1);
            const b = c.task(() => 1);
            c.post((c) => { c.set(a, 2); request(c, "a"); });
            c.post((c) => { c.set(b, 2); request(c, "b"); });
            expect(sent).toEqual(["a", "b"]);
        });
    });

    describe("a post over several tasks", () => {
        test("its writes land in one tick, and are kept or dropped together", () => {
            const { request, take } = requests();
            const from = c.task(() => "xy");
            const to = c.task(() => "");
            const seen = [];
            c.effect((c) => { seen.push(c.get(from) + "|" + c.get(to)); });
            const move = (c, item) => {
                c.set(from, (v) => v.replace(item, ""));
                c.set(to, (v) => v + item);
                request(c, item);
            };
            c.post(move, "x");
            expect(seen).toEqual(["xy|", "y|x"]);
            c.post(move, "y");
            try {
                take("x").fail(new Error("no"));
            } catch (err) { /* thrown to the caller of reject */ }
            expect(c.peek(from) + "|" + c.peek(to)).toBe("x|y");
            take("y").ok();
            expect(c.peek(from) + "|" + c.peek(to)).toBe("x|y");
            expect([from.is(Status.Loading), to.is(Status.Loading)]).toEqual([false, false]);
        });

        test("it waits for the older posts on each of its tasks", () => {
            const { request, sent, take } = requests();
            const a = c.task(() => 0);
            const b = c.task(() => 0);
            c.post((c) => { c.set(a, 1); request(c, "A"); });
            c.post((c) => { c.set(b, 1); request(c, "B"); });
            c.post((c) => { c.set(a, 2); c.set(b, 2); request(c, "AB"); });
            expect(sent).toEqual(["A", "B"]);
            take("A").ok();
            expect(sent).toEqual(["A", "B"]);
            take("B").ok();
            expect(sent).toEqual(["A", "B", "AB"]);
            take("AB").ok();
            expect([c.peek(a), c.peek(b)]).toEqual([2, 2]);
        });

        test("an older post that writes a task late still sends first: no two posts wait on each other", async () => {
            const sent = [];
            const open = {};
            const gate = {};
            const a = c.task(() => "");
            const b = c.task(() => "");
            const run = (name, first, second) => c.post((c) => {
                c.set(first, (v) => v + name);
                c.suspend(new Promise((resolve) => { gate[name] = resolve; }), () => {
                    c.set(second, (v) => v + name);
                    c.suspend(() => new Promise((resolve) => {
                        sent.push(name);
                        open[name] = resolve;
                    }));
                });
            });
            run("old", a, b);
            run("new", b, a);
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
            expect([a.is(Status.Loading), b.is(Status.Loading)]).toEqual([false, false]);
        });
    });

    describe("a plain write to a task", () => {
        test("with no post: it is the value at once", () => {
            let runs = 0;
            const t = c.task(() => { runs++; return 1; });
            const seen = [];
            c.effect((c) => { seen.push(c.get(t)); });
            c.set(t, 5);
            expect([c.peek(t), runs]).toEqual([5, 1]);
            expect(seen).toEqual([1, 5]);
        });

        test("while posts are unsettled: it shows at once, and nothing is dropped", () => {
            const { request, sent, take } = requests();
            const qty = c.task(() => 1);
            const setQty = (c, n) => {
                c.set(qty, n);
                request(c, n, (answer) => { c.set(qty, answer); });
            };
            c.post(setQty, 2);
            c.post(setQty, 3);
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
            const qty = c.task(() => 1);
            c.post((c) => { c.set(qty, 2); request(c, "a"); });
            c.set(qty, (v) => v + 10);
            expect(c.peek(qty)).toBe(12);
            try {
                take("a").fail(new Error("no"));
            } catch (err) { /* thrown to the caller of reject */ }
            expect(c.peek(qty)).toBe(11);
            expect(qty.is(Status.Loading)).toBe(false);
        });

        test("an updater is applied over the server's answer to a post, not over its guess", () => {
            const { request, take } = requests();
            const list = c.task(() => []);
            const guess = { text: "sending" };
            c.post((c) => {
                c.set(list, (v) => v.concat(guess));
                request(c, "a", (saved) => {
                    c.set(list, (v) => v.map((m) => (m === guess ? saved : m)));
                });
            });
            /** A message pushed by the server while the post is unsettled. */
            c.set(list, (v) => v.concat({ text: "pushed" }));
            expect(c.peek(list).map((m) => m.text)).toEqual(["sending", "pushed"]);
            take("a").ok({ text: "sent" });
            expect(c.peek(list).map((m) => m.text)).toEqual(["sent", "pushed"]);
        });

        test("an updater runs when its write lands, on the value the task holds then", () => {
            const t = c.task(() => 1);
            const log = [];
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
            const seen = [];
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

        test("while a post holds a write, an updater that throws is thrown by the flush, and writes nothing", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            c.post((pc) => { pc.set(t, 2); request(pc, "a"); });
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
            const t = c.task(() => "base");
            let ok;
            c.batch(() => {
                c.post((pc) => {
                    pc.set(t, (v) => v + "+post");
                    pc.suspend((resolve) => { ok = resolve; });
                });
                c.set(t, (v) => v + "+plain");
            });
            expect(c.peek(t)).toBe("base+post+plain");
            ok();
            expect(c.peek(t)).toBe("base+post+plain");
            const n = c.task(() => 1);
            let answer;
            c.post((pc) => {
                pc.set(n, (v) => v + 1);
                pc.suspend((resolve) => {
                    answer = (server) => {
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

        test("to a loading task takes the load's place, and its late answer is dropped", async () => {
            let answer;
            let aborted = false;
            const t = c.task((c) => {
                c.controller().signal.addEventListener("abort", () => { aborted = true; });
                return new Promise((resolve) => { answer = resolve; });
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
            const r = root((c) => {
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
            const s = signal(1);
            const prevs = [];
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
            const prevs = [];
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

    describe("a task that loads", () => {
        test("a write of a post drops the load in flight, and the task loads again after", async () => {
            const { request, take } = requests();
            let loads = 0;
            let aborts = 0;
            const answers = [];
            const t = c.task((c) => {
                loads++;
                c.controller().signal.addEventListener("abort", () => { aborts++; });
                return new Promise((resolve) => { answers.push(resolve); });
            }, "seed");
            expect(loads).toBe(1);
            c.post((c) => {
                c.set(t, (v) => v + "+a");
                request(c, "a");
            });
            expect([c.peek(t), aborts, loads]).toEqual(["seed+a", 1, 1]);
            answers[0]("stale");
            await tick();
            expect(c.peek(t)).toBe("seed+a");
            take("a").ok();
            c.peek(t);
            expect(loads).toBe(2);
            expect(t.is(Status.Loading)).toBe(true);
            answers[1]("fresh");
            await tick();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["fresh", false]);
        });

        test("a dep that changes while posts are unsettled loads again once they settle", async () => {
            const { request, take } = requests();
            const id = signal(1);
            let loads = 0;
            const t = c.task((c) => { loads++; return Promise.resolve("list" + c.get(id)); });
            await tick();
            const seen = [];
            c.effect((c) => { seen.push(c.get(t)); });
            c.post((c) => {
                c.set(t, (v) => v + "+a");
                request(c, "a");
            });
            c.set(id, 2);
            expect([c.peek(t), loads]).toEqual(["list1+a", 1]);
            take("a").ok();
            await tick();
            expect([c.peek(t), loads]).toEqual(["list2", 2]);
            expect(seen[seen.length - 1]).toBe("list2");
        });

        test("refresh() waits for the posts too", async () => {
            const { request, take } = requests();
            let loads = 0;
            const t = c.task(() => { loads++; return Promise.resolve("v" + loads); });
            await tick();
            c.post((c) => {
                c.set(t, "guess");
                request(c, "a");
            });
            c.refresh(t);
            await tick();
            expect([c.peek(t), loads]).toEqual(["guess", 1]);
            take("a").ok();
            c.peek(t);
            await tick();
            expect([c.peek(t), loads]).toEqual(["v2", 2]);
        });

        test("a post on a failed task writes over its last value, and clears the error", async () => {
            const { request, take } = requests();
            const fail = signal(false);
            const t = c.task((c) => {
                if (c.get(fail)) {
                    return Promise.reject(new Error("boom"));
                }
                return Promise.resolve("ok");
            });
            await tick();
            c.set(fail, true);
            c.peek(t);
            await tick();
            expect(t.is(Status.Error)).toBe(true);
            c.post((c) => {
                c.set(t, (v) => v + "+a");
                request(c, "a");
            });
            expect([t.is(Status.Error), c.peek(t)]).toEqual([false, "ok+a"]);
            take("a").ok();
            expect([t.is(Status.Error), c.peek(t)]).toEqual([false, "ok+a"]);
        });

        test("a spawn that waits on a task whose dep changed meanwhile gets the reloaded value", async () => {
            const { request, take } = requests();
            const id = signal(1);
            const t = c.task((c) => Promise.resolve("list" + c.get(id)));
            await tick();
            c.post((c) => {
                c.set(t, (v) => v + "+a");
                request(c, "a");
            });
            c.set(id, 2);
            const got = [];
            const r = root((c) => {
                c.spawn((c) => {
                    c.suspend(t, (v) => { got.push(v); });
                });
            });
            await tick();
            expect(got).toEqual([]);
            take("a").ok();
            await tick();
            expect(got).toEqual(["list2"]);
            c.dispose(r);
        });

        test("an eager task with no reader loads again by itself once the posts settle", async () => {
            const { request, take } = requests();
            const id = signal(1);
            let loads = 0;
            const t = c.task((c) => { loads++; return Promise.resolve("list" + c.get(id)); }, void 0, Mode.Eager);
            await tick();
            c.post((c) => {
                c.set(t, "guess");
                request(c, "a");
            });
            c.set(id, 2);
            await tick();
            expect(loads).toBe(1);
            take("a").ok();
            await tick();
            expect(loads).toBe(2);
            expect(c.peek(t)).toBe("list2");
        });

        test("a spawn that waits on the task gets the value the posts leave", async () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            let got;
            c.post((c) => {
                c.set(t, 2);
                request(c, "a", (answer) => { c.set(t, answer); });
            });
            const r = root((c) => {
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
            const qty = c.task(() => 1);
            const setQty = (c, n) => {
                c.set(qty, n);
                c.suspend(() => api(n), (answer) => {
                    c.set(qty, answer);
                });
            };
            c.post(setQty, 2);
            c.post(setQty, 3);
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

        test("that rejects takes its writes back", async () => {
            const api = endpoint();
            const qty = c.task(() => 1);
            const errors = [];
            const r = root((c) => {
                c.recover((err) => { errors.push(err.error.message); });
                c.post((c, n) => {
                    c.set(qty, n);
                    c.suspend(() => api(n), () => {});
                }, 2);
            });
            expect(c.peek(qty)).toBe(2);
            api.calls[0].reject(new Error("offline"));
            await tick();
            expect(c.peek(qty)).toBe(1);
            expect(errors).toEqual(["offline"]);
            c.dispose(r);
        });

        test("a promise passed to suspend with a step is sent already, and its answer is taken in turn", async () => {
            const api = endpoint();
            const list = c.task(() => "");
            const steps = [];
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                c.suspend(api(item), () => { steps.push(item); });
            };
            c.post(add, "a");
            c.post(add, "b");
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
            const list = c.task(() => "");
            const add = (c, item) => {
                c.set(list, (v) => v + item);
                return api(item);
            };
            const r = root((c) => {
                c.recover(() => {});
                c.post(add, "a");
                c.post(add, "b");
            });
            expect(api.args()).toEqual(["a", "b"]);
            api.calls[1].reject(new Error("no"));
            await tick();
            /** The newer one failed while the older is unsettled. */
            expect([c.peek(list), list.is(Status.Loading)]).toEqual(["a", true]);
            api.calls[0].resolve();
            await tick();
            expect([c.peek(list), list.is(Status.Loading)]).toEqual(["a", false]);
            c.dispose(r);
        });

        test("a fn that returns a promise ends with it", async () => {
            const api = endpoint();
            const qty = c.task(() => 1);
            c.post((c, n) => {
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
            const a = c.task(() => 1);
            const b = c.task(() => 1);
            const seen = [];
            c.effect((c) => { seen.push([c.get(a), c.get(b)]); });
            c.post((c) => {
                c.suspend(() => api(), () => {
                    c.set(a, 2);
                    c.set(b, 2);
                });
            });
            api.calls[0].resolve();
            await tick();
            expect(seen).toEqual([[1, 1], [2, 2]]);
        });

        test("two requests in sequence: the second is not sent if the first fails", async () => {
            const first = endpoint();
            const second = endpoint();
            const from = c.task(() => "x");
            const to = c.task(() => "");
            const errors = [];
            const r = root((c) => {
                c.recover((err) => { errors.push(err.error.message); });
                c.post((c) => {
                    c.set(from, "");
                    c.set(to, "x");
                    c.suspend(() => first(), () => {
                        c.suspend(() => second());
                    });
                });
            });
            expect([c.peek(from), c.peek(to)]).toEqual(["", "x"]);
            first.calls[0].reject(new Error("no"));
            await tick();
            expect(second.calls.length).toBe(0);
            expect([c.peek(from), c.peek(to)]).toEqual(["x", ""]);
            expect(errors).toEqual(["no"]);
            c.dispose(r);
        });

        test("two requests in sequence: its writes show until both are done", async () => {
            const first = endpoint();
            const second = endpoint();
            const t = c.task(() => "");
            c.post((c) => {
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
        test("a failed post goes to the handlers of the owner that posted", () => {
            const { request, take } = requests();
            const qty = c.task(() => 1);
            const errors = [];
            const r = root((c) => {
                c.recover((err) => { errors.push([err.type, err.error.message]); });
                c.post((c) => {
                    c.set(qty, 2);
                    request(c, "a");
                });
            });
            take("a").fail(new Error("offline"));
            expect(errors).toEqual([[Defect.Panic, "offline"]]);
            expect(c.peek(qty)).toBe(1);
            c.dispose(r);
        });

        test("a post made in an effect goes to the effect's handlers, then up", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            const log = [];
            const r = root((c) => {
                c.recover((err) => { log.push("root:" + err.error.message); });
                c.effect((c) => {
                    c.recover((err) => {
                        log.push("effect:" + err.error.message);
                        throw err;
                    });
                    c.post((c) => {
                        c.set(t, 2);
                        request(c, "a");
                    });
                });
            });
            take("a").fail(new Error("no"));
            expect(log).toEqual(["effect:no", "root:no"]);
            c.dispose(r);
        });

        test("a post made in a post belongs to the same owner", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            const errors = [];
            const r = root((c) => {
                c.recover((err) => { errors.push(err.error.message); });
                c.post((c) => {
                    c.post((c) => {
                        c.set(t, 2);
                        request(c, "inner");
                    });
                });
            });
            take("inner").fail(new Error("inner failed"));
            expect(errors).toEqual(["inner failed"]);
            c.dispose(r);
        });

        test("an updater that throws is skipped, and its error is thrown by the flush", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            let caught;
            try {
                c.post((c) => {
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
    });

    describe("edges", () => {
        test("a write to a signal in a post is a plain write: a failure does not undo it", () => {
            const { request, take } = requests();
            const s = signal(1);
            c.post((c) => {
                c.set(s, 2);
                request(c, "a");
            });
            try {
                take("a").fail(new Error("no"));
            } catch (err) { /* thrown to the caller of reject */ }
            expect(c.peek(s)).toBe(2);
        });

        test("a post goes on after its owner is disposed", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            const r = root((c) => {
                c.post((c) => {
                    c.set(t, 2);
                    request(c, "a", (answer) => { c.set(t, answer); });
                });
            });
            c.dispose(r);
            take("a").ok(3);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([3, false]);
        });

        test("a task disposed while a post is unsettled is left alone", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            const other = c.task(() => 1);
            c.post((c) => {
                c.set(t, 2);
                c.set(other, 2);
                request(c, "a", () => { c.set(t, 3); });
            });
            c.dispose(t);
            take("a").ok();
            expect([c.peek(other), other.is(Status.Loading)]).toEqual([2, false]);
        });

        test("once a post is over, its context writes as from outside", () => {
            const t = c.task(() => 1);
            let kept;
            c.post((c) => { kept = c; });
            kept.set(t, 5);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([5, false]);
        });

        test("a write its context makes after resolve(), in the same batch, is a plain write", () => {
            const t = c.task(() => 1);
            let finish;
            c.post((c) => {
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
            const versions = [];
            c.post((c) => { versions.push(c.version()); });
            c.post((c) => { versions.push(c.version()); });
            expect(versions[1]).toBe(versions[0] + 1);
        });

        test("a post in a batch runs at once, and its writes land with the batch", () => {
            const t = c.task(() => 1);
            const s = signal(1);
            const seen = [];
            c.effect((c) => { seen.push([c.get(t), c.get(s)]); });
            c.batch(() => {
                c.set(s, 2);
                c.post((c) => { c.set(t, 2); });
            });
            expect(seen).toEqual([[1, 1], [2, 2]]);
        });

        test("a post with a request and no write sends at once", () => {
            const { request, sent, take } = requests();
            c.post((c) => { request(c, "ping"); });
            expect(sent).toEqual(["ping"]);
            take("ping").ok();
        });

        test("a guess written twice by one post in one tick keeps both, in order", () => {
            const { request, take } = requests();
            const t = c.task(() => "");
            c.post((c) => {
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
        test("a task disposed while posts wait behind it: they are sent, and their other tasks settle", async () => {
            const t = c.task(() => 1);
            const u = c.task(() => 10);
            const sent = [];
            let answerA;
            c.post((c) => {
                c.set(t, 2);
                c.suspend((resolve) => { sent.push("a"); answerA = resolve; });
            });
            c.post((c) => {
                c.set(t, 3);
                c.set(u, 11);
                c.suspend((resolve) => { sent.push("b"); resolve(); });
            });
            expect(sent).toEqual(["a"]);
            c.dispose(t);
            expect(sent).toEqual(["a", "b"]);
            expect([c.peek(u), u.is(Status.Loading)]).toEqual([11, false]);
            answerA();
        });

        test("a waiter gets a value when the log ends on a task whose dep turned out unchanged", async () => {
            const s = signal(1);
            const parity = c.compute((c) => c.get(s) % 2);
            const t = c.task((c) => Promise.resolve("L" + c.get(parity)));
            await tick();
            let got = "never", answer;
            c.post((pc) => {
                pc.set(t, "guess");
                pc.suspend((resolve) => {
                    answer = (n) => {
                        pc.set(s, n);
                        resolve();
                    };
                });
            });
            const r = root((c) => {
                c.spawn((c) => { c.suspend(t, (v) => { got = v; }); });
            });
            answer(3);
            await tick();
            expect(got).toBe("L1");
            expect(t.is(Status.Loading)).toBe(false);
            c.dispose(r);
        });

        test("a load that a post dropped can't hold the task by taking its next step", async () => {
            let response, parsed, settle, runs = 0;
            const t = c.task((c) => {
                runs++;
                c.suspend(new Promise((resolve) => { response = resolve; }), () => {
                    c.suspend(new Promise((resolve) => { parsed = resolve; }), (v) => v);
                });
            }, "seed");
            c.post((pc) => {
                pc.set(t, "guess");
                pc.suspend((resolve) => { settle = resolve; });
            });
            const first = response;
            first();
            await tick();
            settle();
            await tick();
            c.peek(t);
            expect(runs).toBe(2);
            response();
            await tick();
            parsed("fresh");
            await tick();
            expect([c.peek(t), t.is(Status.Loading)]).toEqual(["fresh", false]);
        });

        test("a failed task written by a post that fails loads again, and is not left looking healthy", async () => {
            let loads = 0, fail;
            const t = c.task(() => {
                loads++;
                if (loads === 1) {
                    return Promise.reject(new Error("load failed"));
                }
                return Promise.resolve("loaded");
            }, "seed");
            await tick();
            expect(t.is(Status.Error)).toBe(true);
            const r = root((c) => {
                c.recover(() => {});
                c.post((pc) => {
                    pc.set(t, (v) => v + "+guess");
                    pc.suspend((_, reject) => { fail = reject; });
                });
            });
            expect(c.peek(t)).toBe("seed+guess");
            fail(new Error("post failed"));
            c.peek(t);
            await tick();
            expect([c.peek(t), loads]).toEqual(["loaded", 2]);
            c.dispose(r);
        });

        test("an updater that throws is thrown once, not by every later flush", () => {
            const t = c.task(() => 1);
            let done;
            const attempt = (fn) => {
                try {
                    fn();
                    return "ok";
                } catch (err) {
                    return "threw " + err.error.message;
                }
            };
            expect(attempt(() => c.post((pc) => {
                pc.set(t, () => { throw new Error("upd"); });
                pc.suspend((resolve) => { done = resolve; });
            }))).toBe("threw upd");
            expect(attempt(() => c.post((pc) => {
                pc.set(t, (n) => n + 1);
                pc.suspend((resolve) => { resolve(); });
            }))).toBe("ok");
            expect(attempt(() => done())).toBe("ok");
            expect(c.peek(t)).toBe(2);
        });

        test("a reader that throws does not fail a post whose step is about to send", async () => {
            const t = c.task(() => 1);
            let bad = false, answer1;
            const sent = [], failed = [], readerErrors = [];
            const readers = root((c) => {
                c.recover((err) => { readerErrors.push(err.error.message); });
                c.effect((c) => {
                    c.get(t);
                    if (bad) {
                        throw new Error("reader");
                    }
                });
            });
            const r = root((c) => {
                c.recover((err) => { failed.push(err.error.message); });
                c.post((pc) => {
                    pc.set(t, 2);
                    pc.suspend(() => new Promise((resolve) => { sent.push("r1"); answer1 = resolve; }), () => {
                        bad = true;
                        pc.set(t, 3);
                        pc.suspend(() => { sent.push("r2"); return Promise.resolve(); }, () => {});
                    });
                });
            });
            answer1();
            await tick();
            expect(sent).toEqual(["r1", "r2"]);
            expect(readerErrors).toEqual(["reader"]);
            expect(failed).toEqual([]);
            expect(c.peek(t)).toBe(3);
            c.dispose(r);
            c.dispose(readers);
        });

        test("an unhandled reader error at a post's suspend is an unhandled rejection, not the post's failure", () => {
            const out = runIsolated(`
                const t = c.task(() => 1);
                let bad = false, answer1;
                const sent = [], failed = [];
                c.effect((c) => {
                    c.get(t);
                    if (bad) {
                        throw new Error("reader");
                    }
                });
                root((c) => {
                    c.recover((err) => { failed.push(err.error.message); });
                    c.post((pc) => {
                        pc.set(t, 2);
                        pc.suspend(() => new Promise((resolve) => { sent.push("r1"); answer1 = resolve; }), () => {
                            bad = true;
                            pc.set(t, 3);
                            pc.suspend(() => { sent.push("r2"); return Promise.resolve(); }, () => {});
                        });
                    });
                });
                answer1();
                setTimeout(() => console.log(JSON.stringify({ sent, failed, rejected, value: c.peek(t) })), 30);
            `);
            expect(out).toEqual({ sent: ["r1", "r2"], failed: [], rejected: ["reader"], value: 3 });
        });

        test("a failed post's writes are all taken back before the next request is sent", () => {
            const a = c.task(() => "a0");
            const b = c.task(() => "b0");
            let fail, payload;
            const r = root((c) => {
                c.recover(() => {});
                c.post((pc) => {
                    pc.set(a, "a1");
                    pc.set(b, "b1");
                    pc.suspend((_, reject) => { fail = reject; });
                });
                c.post((pc) => {
                    pc.set(a, (v) => v + "+x");
                    pc.suspend((resolve) => {
                        payload = [c.peek(a), c.peek(b)];
                        resolve();
                    });
                });
            });
            fail(new Error("no"));
            expect(payload).toEqual(["a0+x", "b0"]);
            expect([c.peek(a), c.peek(b)]).toEqual(["a0+x", "b0"]);
            c.dispose(r);
        });

        test("a plain write made after a post's write, outside any run, lands after it", () => {
            const t = c.task(() => "base");
            let pc, done;
            c.post((c) => {
                pc = c;
                c.suspend((resolve) => { done = resolve; });
            });
            pc.set(t, "post-write");
            c.set(t, "plain-write");
            expect(c.peek(t)).toBe("plain-write");
            done();
            expect(c.peek(t)).toBe("plain-write");
        });

        test("a post with no request on a loading task drops the load, and the task loads again", async () => {
            let loads = 0;
            const answers = [];
            const t = c.task(() => {
                loads++;
                return new Promise((resolve) => { answers.push(resolve); });
            }, "seed");
            let got = "never";
            const r = root((c) => {
                c.spawn((c) => { c.suspend(t, (v) => { got = v; }); });
            });
            await tick();
            c.post((pc) => { pc.set(t, "x"); });
            await tick();
            expect([c.peek(t), t.is(Status.Loading), loads, got]).toEqual(["x", true, 2, "never"]);
            answers[1]("loaded");
            await tick();
            expect(got).toBe("loaded");
            c.dispose(r);
        });
    });

    describe("a post over two tasks, one of them stale when it settles", () => {
        test("a waiter on both resumes once, after the stale one has loaded again", async () => {
            const { request, take } = requests();
            const id = signal(1);
            const a = c.task(() => Promise.resolve("a"));
            const answers = [];
            let loads = 0;
            const b = c.task((c) => {
                loads++;
                c.get(id);
                c.suspend(new Promise((resolve) => { answers.push(resolve); }), (v) => v);
            }, "b0");
            answers[0]("b1");
            await tick();
            const got = [];
            const r = root((c) => {
                c.spawn((c) => {
                    c.suspend([a, b], (vs) => { got.push(vs.join("|")); });
                });
                c.spawn((c) => {
                    c.suspend(b, (v) => { got.push("cb:" + v); });
                });
            });
            await tick();
            got.length = 0;
            c.post((pc) => {
                pc.set(a, "a+");
                pc.set(b, (v) => v + "+");
                request(pc, "x");
            });
            c.set(id, 2);
            await tick();
            expect(got).toEqual([]);
            take("x").ok();
            await tick();
            expect([b.is(Status.Loading), loads]).toEqual([true, 2]);
            expect(got).toEqual([]);
            answers[1]("b2");
            await tick();
            expect(got.slice().sort()).toEqual(["a+|b2", "cb:b2"]);
            expect([a.is(Status.Loading), b.is(Status.Loading)]).toEqual([false, false]);
            c.dispose(r);
        });
    });

    describe("nothing a post or a task write runs sees half a batch", () => {
        const graph = () => {
            const s = signal(1), s2 = signal(10);
            const saw = [];
            const x = c.compute((c) => { const v = c.get(s) + "," + c.get(s2); saw.push(v); return v; });
            const rr = c.compute((c) => "rr(" + c.get(x) + ")");
            saw.length = 0;
            return { s, s2, saw, x, rr };
        };

        test("a request is sent once every write of its batch has landed", () => {
            const { s, s2, saw, rr } = graph();
            const t = c.task(() => "base");
            let payload;
            c.batch(() => {
                c.set(s, 2);
                c.post((pc) => {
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

        test("the recover handler of a post that fails in a batch reads the whole batch", () => {
            const { s, s2, saw, rr } = graph();
            const t = c.task(() => "base");
            let fail, seen;
            const r = root((c) => {
                c.recover(() => { seen = c.peek(rr); });
                c.post((pc) => {
                    pc.set(t, "guess");
                    pc.suspend((_, reject) => { fail = reject; });
                });
            });
            c.batch(() => {
                c.set(s, 2);
                fail(new Error("no"));
                c.set(s2, 20);
            });
            expect(seen).toBe("rr(2,20)");
            expect(saw).toEqual(["2,20"]);
            expect(c.peek(rr)).toBe("rr(2,20)");
            c.dispose(r);
        });

        test("the cleanups of a load that a write takes the place of read the whole batch", () => {
            const { s, s2 } = graph();
            const seen = [];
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

        test("a request made before the post's write in one fn still takes its turn on that task", () => {
            const t = c.task(() => "base");
            const sent = [];
            let first;
            c.post((pc) => {
                pc.set(t, (v) => v + "+e");
                pc.suspend((resolve) => { sent.push("E"); first = resolve; });
            });
            c.post((pc) => {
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
        test("two requests that read a compute, around a write to a task it reads: the compute ends up right", () => {
            const s = signal(1);
            const b = c.task(() => "b0");
            const x = c.compute((c) => c.get(s) + "," + c.get(b));
            const rr = c.compute((c) => "rr(" + c.get(x) + ")");
            const seen = [];
            const r = root((c) => { c.effect((c) => { seen.push(c.get(rr)); }); });
            c.batch(() => {
                c.set(s, 2);
                c.post((pc) => { pc.suspend((resolve) => { c.peek(rr); resolve(); }); });
                c.set(b, "b1");
                c.post((pc) => { pc.suspend((resolve) => { c.peek(rr); resolve(); }); });
            });
            expect([c.peek(x), c.peek(rr)]).toEqual(["2,b1", "rr(2,b1)"]);
            expect(seen[seen.length - 1]).toBe("rr(2,b1)");
            c.dispose(r);
        });

        test("a request made before the post's write does not move the write ahead of one made in between", () => {
            const t = c.task(() => "base");
            let ok;
            c.post((pc) => {
                pc.suspend((resolve) => { ok = resolve; });
                c.set(t, "plain");
                pc.set(t, "a");
            });
            expect(c.peek(t)).toBe("a");
            ok();
            expect(c.peek(t)).toBe("a");
        });

        test("a write made before the load is answered, in one batch, takes the load's place", () => {
            let done;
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
            let done;
            const t = c.task((c) => { c.suspend((resolve) => { done = resolve; }); }, "seed");
            c.batch(() => {
                done("answer");
                c.set(t, (v) => v + "+u");
            });
            expect(c.peek(t)).toBe("answer+u");
        });

        test("what a request writes has landed when the next step runs", () => {
            const s = signal(1);
            const t = c.task(() => new Promise(() => {}), "seed");
            let saw;
            const w = c.task((c) => { c.suspend(t, (v) => { saw = "t=" + v + ", s=" + c.peek(s); return v; }); });
            c.post((pc) => {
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
            let posts = 0;
            const again = (pc) => {
                posts++;
                pc.suspend((resolve) => {
                    resolve();
                    c.post(again);
                });
            };
            let caught;
            try {
                c.post(again);
            } catch (err) {
                caught = err;
            }
            expect(String(caught.error.message)).toBe("Cycle detected");
            expect(posts).toBeGreaterThan(1000);
            /** The queue is clean: a later write and a later post work. */
            const t = c.task(() => 1);
            c.set(t, 2);
            let sent = false;
            c.post((pc) => {
                pc.set(t, 3);
                pc.suspend((resolve) => { sent = true; resolve(); });
            });
            expect([c.peek(t), sent, t.is(Status.Loading)]).toEqual([3, true, false]);
        });

        test("a batch may hold any number of task writes: only steps that queue steps count as a cycle", () => {
            const rows = c.task(() => 0);
            const u = c.task(() => "ubase");
            let done, ok;
            const l = c.task((c) => { c.suspend((resolve) => { done = resolve; }); }, "lseed");
            c.post((pc) => {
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
            const t = c.task(() => 0);
            let left = 20000;
            const next = (pc) => {
                pc.set(t, (n) => n + 1);
                pc.suspend((resolve) => {
                    resolve();
                    if (--left > 0) {
                        c.post(next);
                    }
                });
            };
            c.post(next);
            expect([c.peek(t), t.is(Status.Loading)]).toEqual([20000, false]);
        });

        test("an updater of a settling post and a waiter of another of its tasks: a compute both pull ends up right", () => {
            const s = signal(1);
            const t1 = c.task(() => "b1");
            const t2 = c.task(() => "b2");
            const m = c.compute((c) => c.get(t2) + (c.loading(t2) ? "(loading)" : ""));
            const rr = c.compute((c) => "rr(" + c.get(s) + "," + c.get(m) + ")");
            let armed = false, ok;
            c.post((pc) => {
                pc.set(t1, (v) => {
                    if (armed) {
                        c.peek(rr);
                    }
                    return v + "+p";
                });
                pc.set(t2, "g2");
                pc.suspend((resolve) => { ok = resolve; });
            });
            /** A younger post keeps the first task's log open, so the settled front folds. */
            c.post((pc) => {
                pc.set(t1, "q");
                pc.suspend(() => {});
            });
            const w = c.task((c) => { c.suspend(t2, (v) => { c.peek(rr); return v; }); });
            c.peek(rr);
            armed = true;
            c.batch(() => {
                c.set(s, 2);
                ok();
            });
            expect([c.peek(m), c.peek(rr), c.peek(w)]).toEqual(["g2", "rr(2,g2)", "g2"]);
        });

        test("after a flush stopped as a cycle, task writes and posts still work", () => {
            const s = signal(0);
            const t = c.task(() => "base");
            const other = c.task(() => "o");
            const r = root((c) => {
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
            c.post((pc) => {
                pc.set(other, "g");
                pc.suspend((resolve) => { sent = true; resolve(); });
            });
            expect([c.peek(other), sent, other.is(Status.Loading)]).toEqual(["g", true, false]);
        });
    });

    describeSrc("engine state", () => {
        test("a settled log leaves nothing behind", () => {
            const { request, take } = requests();
            const t = c.task(() => 1);
            let post;
            c.post((c) => {
                post = c;
                c.set(t, 2);
                request(c, "a");
            });
            expect(t._chan._log.length).toBe(3);
            take("a").ok();
            expect(t._chan._log).toBe(null);
            expect(post._tasks).toBe(null);
            expect(post._send).toBe(null);
            expect(post._resolve).toBe(null);
            expect(post._pending).toBe(null);
        });

        test("settled writes fold into the first slot of the log", () => {
            const { request, take } = requests();
            const t = c.task(() => "");
            const add = (c, item) => {
                c.set(t, (v) => v + item);
                request(c, item);
            };
            c.post(add, "a");
            c.post(add, "b");
            c.post(add, "c");
            expect(t._chan._log.length).toBe(7);
            take("a").ok();
            expect(t._chan._log[0]).toBe("a");
            expect(t._chan._log.length).toBe(5);
        });
    });
});

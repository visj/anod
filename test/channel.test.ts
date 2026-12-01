import { describe, describeDev, test, expect, expectCollected, deferred } from "#test-runner";
import { c, Status, Defect } from "#anod";
import type { Channel, Post, Task } from "#anod";

/* channel(value): a value with no fn, which changes only by writes. A  */
/* post's write to it is shown on top of it until the post settles.    */
/* -------------------------------------------------------------------- */

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A post in the callback form: the request waits for the test. */
/** An open request: the test answers or fails it. */
interface Req { tag: unknown; ok(answer?: unknown): void; fail(err: unknown): void }

function requests() {
    const open: Req[] = [];
    /** The answer is the post's step: what onAnswer writes is the post's. */
    const request = <T, A = T>(c: Post, tag: T, onAnswer?: (answer: A) => unknown) => {
        c.suspend<A>((resolve, reject) => {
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
    return { request, take };
}

/** Fails a request: the failure is the channel's, and not thrown. */
function failed(req: Req) {
    req.fail(new Error("offline"));
}

describe("channel(value)", () => {
    test("holds its value, and is not loading", () => {
        const cart = c.channel(["a"]);
        expect(c.peek(cart)).toEqual(["a"]);
        expect(cart.is(Status.Loading)).toBe(false);
    });

    test("a plain write is its value, and an updater gets the current one", () => {
        const count = c.channel(1);
        const seen: number[] = [];
        c.effect((c) => { seen.push(c.get(count)); });
        c.set(count, 2);
        c.set(count, (n) => n * 10);
        expect(seen).toEqual([1, 2, 20]);
    });

    test("a post's write is shown at once, loading, and kept when the post settles", () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        const seen: string[] = [];
        c.effect((c) => { seen.push(c.get(cart).join(",")); });
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        expect(c.peek(cart)).toEqual(["a", "b"]);
        expect(cart.is(Status.Loading)).toBe(true);
        take("b").ok();
        expect(c.peek(cart)).toEqual(["a", "b"]);
        expect(cart.is(Status.Loading)).toBe(false);
        /** A confirm that keeps the value its guess showed changes no
         *  value: a reader of the value alone doesn't run again. */
        expect(seen).toEqual(["a", "a,b"]);
    });

    test("a post that writes nothing still makes the channel load until it settles", () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        const seen: boolean[] = [];
        c.effect((c) => { seen.push(c.loading(cart)); });
        c.post(cart, (c) => { request(c, "b"); });
        expect(cart.is(Status.Loading)).toBe(true);
        take("b").ok();
        expect(cart.is(Status.Loading)).toBe(false);
        expect(c.peek(cart)).toEqual(["a"]);
        expect(seen).toEqual([false, true, false]);
    });

    test("a failed post takes its write back, and the channel holds the error", () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        failed(take("b"));
        expect(cart.is(Status.Loading)).toBe(false);
        expect(cart.is(Status.Error)).toBe(true);
        /** The global c.error() gives the Defect; c.peek() the value
         *  the failed write was taken out of. */
        expect(c.error(cart) instanceof Defect).toBe(true);
        expect((c.error(cart)!.error as Error).message).toBe("offline");
        expect(c.peek(cart)).toEqual(["a"]);
        expect(cart.is(Status.Error)).toBe(true);
    });

    test("a reader's c.get() of a failed channel gives the value taken back, and c.error() its error", () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        const seen: string[] = [];
        const r = c.root((c) => {
            c.effect((c) => {
                let value;
                try {
                    value = c.get(cart).join(",");
                } catch (err) {
                    value = "threw " + err.error.message;
                }
                const err = c.error(cart);
                seen.push(err === null ? value : value + " " + (err.error as Error).message);
            });
        });
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        failed(take("b"));
        expect(seen).toEqual(["a", "a,b", "a offline"]);
        c.dispose(r);
    });

    test("the error stays while a new post starts and an older post settles, and a plain write ends it", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        c.post(qty, (c) => {
            c.set(qty, (n) => n + 10);
            request(c, "B");
        });
        failed(take("A"));
        expect(qty.is(Status.Error)).toBe(true);
        /** Starts, and writes nothing yet. */
        c.post(qty, (c) => { request(c, "C"); });
        expect(qty.is(Status.Error)).toBe(true);
        take("B").ok();
        expect(qty.is(Status.Error)).toBe(true);
        take("C").ok();
        expect(qty.is(Status.Error)).toBe(true);
        expect(qty.is(Status.Loading)).toBe(false);
        c.set(qty, 5);
        expect(qty.is(Status.Error)).toBe(false);
        expect(c.peek(qty)).toBe(5);
    });

    test("a new post's write to the channel ends the error", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        failed(take("A"));
        expect(qty.is(Status.Error)).toBe(true);
        c.post(qty, (c) => {
            c.set(qty, (n) => n + 10);
            request(c, "B");
        });
        expect(qty.is(Status.Error)).toBe(false);
        expect(c.peek(qty)).toBe(11);
        take("B").ok();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([11, false]);
    });

    test("a throw in the post's fn is thrown to the caller of c.post(): nothing lands, and the channel never sees the post", () => {
        const qty = c.channel(1);
        const seen: ((number | boolean)[])[] = [];
        c.effect((c) => { seen.push([c.get(qty), c.loading(qty)]); });
        let sent = 0;
        let caught = null;
        try {
            c.post(qty, (c) => {
                c.set(qty, 2);
                c.suspend(() => { sent++; });
                throw new Error("invalid");
            });
        } catch (err) {
            caught = err;
        }
        /** A Defect, as for an updater that throws in c.set() on a channel. */
        expect(caught.error.message).toBe("invalid");
        expect([c.peek(qty), qty.is(Status.Loading), qty.is(Status.Error), sent]).toEqual([1, false, false, 0]);
        expect(seen).toEqual([[1, false]]);
    });

    test("a write to anything but its channel is a plain write, kept when the post fails", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        const other = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            c.set(other, 2);
            request(c, "A");
        });
        expect(other.is(Status.Loading)).toBe(false);
        failed(take("A"));
        expect([c.peek(other), other.is(Status.Error)]).toEqual([2, false]);
        expect(qty.is(Status.Error)).toBe(true);
    });

    test("the server's answer takes the place of the post's guess", async () => {
        let answer!: (value: Item) => void;
        /** A cart line: id is null until the server answers. */
        type Item = { id: number | null; name: string };
        const cart = c.channel([] as Item[]);
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, { id: null, name: "pen" }]);
            c.suspend(new Promise<Item>((resolve) => { answer = resolve; }), (saved) => {
                c.set(cart, (l) => l.map((item) => item.id === null ? saved : item));
            });
        });
        expect(c.peek(cart)).toEqual([{ id: null, name: "pen" }]);
        answer({ id: 7, name: "pen" });
        await tick();
        expect(c.peek(cart)).toEqual([{ id: 7, name: "pen" }]);
        expect(cart.is(Status.Loading)).toBe(false);
    });

    test("of two posts, the one that fails is taken back and the other kept", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        const shown = () => c.peek(qty);
        c.post(qty, (c) => {
            c.set(qty, (n) => n + 1);
            request(c, "A", (n: unknown) => c.set(qty, n));
        });
        c.post(qty, (c) => {
            c.set(qty, (n) => n + 1);
            request(c, "B");
        });
        expect(shown()).toBe(3);
        take("A").ok(2);
        expect(shown()).toBe(3);
        failed(take("B"));
        expect(qty.is(Status.Loading)).toBe(false);
        expect((c.error(qty)!.error as Error).message).toBe("offline");
        expect(c.peek(qty)).toBe(2);
    });

    test("posts to one channel send their requests one at a time, in the order they started", () => {
        const qty = c.channel(1);
        const sent: string[] = [];
        const answers: Record<string, () => void> = {};
        const send = (tag: string) => {
            c.post(qty, (c) => {
                c.set(qty, (n) => n + 1);
                c.suspend((resolve) => {
                    sent.push(tag);
                    answers[tag] = resolve;
                });
            });
        };
        send("A");
        send("B");
        expect([sent, c.peek(qty)]).toEqual([["A"], 3]);
        answers.A();
        expect(sent).toEqual(["A", "B"]);
        answers.B();
        expect([c.peek(qty), qty.is(Status.Loading)]).toEqual([3, false]);
    });

    test("a plain write while a post is unsettled joins its order, and outlives the post", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        c.set(qty, 10);
        expect(c.peek(qty)).toBe(10);
        failed(take("A"));
        expect(qty.is(Status.Loading)).toBe(false);
        /** The plain write came before the failure: the error stays. */
        expect(qty.is(Status.Error)).toBe(true);
        expect(c.peek(qty)).toBe(10);
    });

    test("a refresh does nothing, during a post or after", () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        // @ts-expect-error: refresh() takes no channel; this pins that it does nothing
        c.refresh(cart);
        expect([c.peek(cart), cart.is(Status.Loading)]).toEqual([["a", "b"], true]);
        take("b").ok();
        expect(c.peek(cart)).toEqual(["a", "b"]);
        // @ts-expect-error: refresh() takes no channel; this pins that it does nothing
        c.refresh(cart);
        expect([c.peek(cart), cart.is(Status.Loading)]).toEqual([["a", "b"], false]);
    });

    test("a task that suspends on it waits for the settled value", async () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        const size = c.task((c) => { c.suspend(cart, (l) => l.length); });
        const seen: ((boolean | void)[])[] = [];
        c.effect((c) => { seen.push([c.get(size), c.loading(size)]); });
        await tick();
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        await tick();
        take("b").ok();
        await tick();
        /** cart is settled at the first run: the step runs before the
         *  run ends, so size starts settled. */
        expect(seen).toEqual([[1, false], [1, true], [2, false]]);
    });

    test("a task that suspends on it while posts are in flight resumes once the last one settles", async () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        c.post(qty, (c) => {
            c.set(qty, (n) => n * 10);
            request(c, "B");
        });
        let steps = 0;
        const read = c.task((c) => {
            c.suspend(qty, (n) => {
                steps++;
                return n;
            });
        });
        c.effect((c) => { c.get(read); });
        await tick();
        expect([read.is(Status.Loading), steps]).toEqual([true, 0]);
        take("A").ok();
        await tick();
        expect([read.is(Status.Loading), steps]).toEqual([true, 0]);
        take("B").ok();
        await tick();
        expect([c.peek(read), read.is(Status.Loading), steps]).toEqual([20, false, 1]);
    });

    test("a task that suspends on it while posts are in flight resumes with onReject if the last leaves it in error", async () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        c.post(qty, (c) => {
            c.set(qty, (n) => n * 10);
            request(c, "B");
        });
        const log: string[] = [];
        const read = c.task((c) => {
            c.suspend(qty, (n) => {
                log.push("resolve " + n);
                return n;
            }, (err) => {
                log.push("reject " + (err.error as Error).message);
                return -1;
            });
        });
        c.effect((c) => { c.get(read); });
        await tick();
        failed(take("A"));
        await tick();
        expect([read.is(Status.Loading), log]).toEqual([true, []]);
        take("B").ok();
        await tick();
        expect(log).toEqual(["reject offline"]);
        expect([c.peek(read), read.is(Status.Loading), read.is(Status.Error)]).toEqual([-1, false, false]);
    });

    test("a spawn that suspends on it: a failure in flight and a plain write that ends it, then the last post settling resumes it with the plain write", async () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        const got: unknown[] = [];
        const r = c.root((r) => {
            r.spawn((c) => {
                c.suspend(qty, (v) => {
                    got.push(v);
                }, (err) => {
                    got.push("error: " + (err.error as Error).message);
                });
            });
        });
        c.post(qty, (c) => {
            c.set(qty, 3);
            request(c, "B");
        });
        failed(take("A"));
        expect(c.error(qty)!.error).toEqual(new Error("offline"));
        c.set(qty, 50);
        expect(c.error(qty)).toBe(null);
        expect(got).toEqual([]);
        take("B").ok();
        await tick();
        expect(got).toEqual([50]);
        c.dispose(r);
    });

    test("a bound compute and a bound effect read it", () => {
        const cart = c.channel(["a"]);
        const size = c.compute(cart, (l) => l.length);
        const seen: number[] = [];
        c.effect(cart, (l) => { seen.push(l.length); });
        c.set(cart, (l) => [...l, "b"]);
        expect(c.peek(size)).toBe(2);
        expect(seen).toEqual([1, 2]);
    });

    test("a bound task and a bound spawn read a post's guess, and the value taken back when it fails, and never fail", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        const seen: number[] = [];
        let t!: Task<number>;
        const r = c.root((r) => {
            t = r.task(qty, (v) => v * 10);
            r.spawn(qty, (v) => {
                seen.push(v);
            });
        });
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        expect([c.peek(t), seen]).toEqual([20, [1, 2]]);
        failed(take("A"));
        expect([c.peek(t), t.is(Status.Error), seen]).toEqual([10, false, [1, 2, 1]]);
        c.dispose(r);
    });

    test("one made in a root is not owned by it, and outlives it", () => {
        let count!: Channel<number>;
        const seen: number[] = [];
        const app = c.root((c) => {
            count = c.channel(1);
            c.effect(count, (n) => { seen.push(n); });
        });
        c.set(count, 2);
        expect(seen).toEqual([1, 2]);
        c.dispose(app);
        expect(count.is(Status.Disposed)).toBe(false);
        c.set(count, 3);
        expect(c.peek(count)).toBe(3);
        expect(seen).toEqual([1, 2]);
    });

    test("one made on the global c has no owner, and outlives a root that reads it", () => {
        const count = c.channel(1);
        const seen: number[] = [];
        const app = c.root((c) => {
            c.effect(count, (n) => { seen.push(n); });
        });
        c.dispose(app);
        c.set(count, 2);
        expect(c.peek(count)).toBe(2);
        expect(count.is(Status.Disposed)).toBe(false);
        expect(seen).toEqual([1]);
    });

    test("a function is a value: channel(fn) holds it", () => {
        const fn = () => 1;
        const held = c.channel(fn);
        expect(c.peek(held)).toBe(fn);
    });

    test("a promise is a value: channel(promise) holds it, and is not loading", async () => {
        const d = deferred();
        const held = c.channel(d.promise);
        expect(held.is(Status.Loading)).toBe(false);
        d.resolve(5);
        await tick();
        expect(c.peek(held)).toBe(d.promise);
    });

    test("an async iterable is a value: channel(response.body) holds the stream untouched", async () => {
        const body = new Response("abc").body;
        const held = c.channel(body);
        await tick();
        expect(c.peek(held)).toBe(body);
        expect(body!.locked).toBe(false);
    });

    test("is collected like a signal once nothing holds it", async () => {
        let free, read;
        (() => {
            free = new WeakRef(c.channel(1));
            const count = c.channel(1);
            read = new WeakRef(count);
            const app = c.root((c) => {
                c.effect((c) => { c.get(count); });
            });
            c.dispose(app);
        })();
        await expectCollected([free, read]);
    });

    test("is collected once a post on it has settled", async () => {
        let ref;
        const { request, take } = requests();
        (() => {
            const cart = c.channel(["a"]);
            ref = new WeakRef(cart);
            c.post(cart, (c) => {
                c.set(cart, (l) => [...l, "b"]);
                request(c, "b");
            });
        })();
        take("b").ok();
        await expectCollected([ref]);
    });

    test("a compute, a bound compute, a bound effect and c.subscribe() over a failed channel keep running with the value taken back", () => {
        const { request, take } = requests();
        const cart = c.channel(["a"]);
        const size = c.compute((c) => c.get(cart).length);
        const bound = c.compute(cart, (l) => l.join(","));
        const seen: string[] = [];
        const on: string[] = [];
        const e = c.effect(cart, (l) => { seen.push(l.join(",")); });
        const a = c.subscribe(cart, (l) => { on.push(l.join(",")); });
        c.post(cart, (c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        expect([c.peek(size), c.peek(bound)]).toEqual([2, "a,b"]);
        failed(take("b"));
        expect(cart.is(Status.Error)).toBe(true);
        /** None of them fails: they read ["a"], and the channel keeps the error. */
        expect([c.peek(size), c.peek(bound)]).toEqual([1, "a"]);
        expect([size.is(Status.Error), bound.is(Status.Error), e.is(Status.Error), a.is(Status.Error)]).toEqual([false, false, false, false]);
        expect(seen).toEqual(["a", "a,b", "a"]);
        expect(on).toEqual(["a", "a,b", "a"]);
        /** And they go on with the next write, which ends the error. */
        c.set(cart, (l) => [...l, "c"]);
        expect(cart.is(Status.Error)).toBe(false);
        expect([c.peek(size), c.peek(bound)]).toEqual([2, "a,c"]);
        expect(seen).toEqual(["a", "a,b", "a", "a,c"]);
        expect(on).toEqual(["a", "a,b", "a", "a,c"]);
        c.dispose(e);
        c.dispose(a);
    });

    test("a root's c.error() reads a failed channel's Defect without subscribing, as the global c.error() does at idle", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        const fromRoot: unknown[] = [];
        const inRun: unknown[] = [];
        /** Changed 2026-11-29: a root's context is for the code in its
         *  tree: the reads at idle go through a closure its fn defines,
         *  as a listener's would. */
        let read!: () => [Defect | null, number];
        const r = c.root((r) => {
            fromRoot.push(r.error(qty));
            read = () => [r.error(qty), r.peek(qty)];
            /** Reads the channel through the root's c only. The global
             *  c can't be used in a run (see the dev build's test below). */
            r.effect(() => {
                fromRoot.push(r.error(qty));
            });
            /** The run's own c.error() subscribes. */
            r.effect((cx) => { inRun.push(cx.error(qty)); });
        });
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        failed(take("A"));
        expect(qty.is(Status.Error)).toBe(true);
        /** The effect that read through the root c never ran again. */
        expect(fromRoot).toEqual([null, null]);
        expect(inRun.length).toBe(3);
        const defect = inRun[2];
        expect(defect instanceof Defect && defect.error.message).toBe("offline");
        expect(c.error(qty)).toBe(defect);
        const [rootError, rootValue] = read();
        expect(rootError).toBe(defect);
        /** c.peek() gives the value taken back, on either. */
        expect([c.peek(qty), rootValue]).toEqual([1, 1]);
        /** A write ends the error, for them too. */
        c.set(qty, 3);
        expect([c.error(qty), read()[0]]).toEqual([null, null]);
        c.dispose(r);
    });

    test("the global c.loading() at idle and a root's c.loading() in a run read a channel's loading without subscribing, and with no sender are false", () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        const seen: boolean[][] = [];
        /** The global c can't be used in a run: an effect in the root's
         *  tree reads through the root's c. */
        const r = c.root((rc) => {
            rc.effect(() => { seen.push([rc.loading(qty), rc.loading()]); });
        });
        expect([c.loading(qty), c.loading()]).toEqual([false, false]);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        expect([c.loading(qty), c.loading([qty]), c.loading()]).toEqual([true, true, false]);
        failed(take("A"));
        expect([c.loading(qty), c.loading()]).toEqual([false, false]);
        expect(seen).toEqual([[false, false]]);
        c.dispose(r);
    });

    test("a waiter on a channel that has failed still resumes with onReject, given the Defect", async () => {
        const { request, take } = requests();
        const qty = c.channel(1);
        c.post(qty, (c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        failed(take("A"));
        const log: string[] = [];
        const read = c.task((c) => {
            c.suspend(qty, (n) => {
                log.push("resolve " + n);
                return n;
            }, (err) => {
                log.push("reject " + (err instanceof Defect) + " " + (err.error as Error).message);
                return -1;
            });
        });
        const e = c.effect((c) => { c.get(read); });
        await tick();
        expect(log).toEqual(["reject true offline"]);
        expect([c.peek(read), read.is(Status.Error), qty.is(Status.Error), c.peek(qty)]).toEqual([-1, false, true, 1]);
        c.dispose(e);
    });

    test("is collected once a post on it has failed", async () => {
        let ref;
        const { request, take } = requests();
        (() => {
            const cart = c.channel(["a"]);
            ref = new WeakRef(cart);
            c.post(cart, (c) => {
                c.set(cart, (l) => [...l, "b"]);
                request(c, "b");
            });
        })();
        failed(take("b"));
        await expectCollected([ref]);
    });
});

describeDev("the global c on a channel inside a run", () => {
    const INSIDE = "Cannot use the global c inside a callback anod runs: use the context it gives";

    test("the global c.error() and c.loading() throw in an effect's run, where they read without subscribing before", () => {
        const qty = c.channel(1);
        const errors: string[] = [];
        const e = c.effect(() => {
            try {
                // oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
                c.error(qty);
            } catch (err) {
                errors.push((err as Error).message);
            }
            try {
                // oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
                c.loading(qty);
            } catch (err) {
                errors.push((err as Error).message);
            }
        });
        expect(errors).toEqual([INSIDE, INSIDE]);
        c.dispose(e);
    });
});

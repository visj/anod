import { describe, test, expect, expectCollected } from "#test-runner";
import { root, c, Status } from "#anod";

/* c.task(value): a task with no fn, which changes only by writes. A   */
/* post's write is shown on top of it until the post settles.          */
/* -------------------------------------------------------------------- */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A post in the callback form: the request waits for the test. */
function requests() {
    const open = [];
    const request = (c, tag, onAnswer) => {
        c.suspend((resolve, reject) => {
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
    return { request, take };
}

/** Fails a request, and returns what the failure threw. */
function failed(req) {
    try {
        req.fail(new Error("offline"));
    } catch (err) {
        return err;
    }
}

describe("c.task(value)", () => {
    test("holds its value, and is not loading", () => {
        const cart = c.task(["a"]);
        expect(c.peek(cart)).toEqual(["a"]);
        expect(cart.is(Status.Loading)).toBe(false);
    });

    test("a plain write is its value, and an updater gets the current one", () => {
        const count = c.task(1);
        const seen = [];
        c.effect((c) => { seen.push(c.get(count)); });
        c.set(count, 2);
        c.set(count, (n) => n * 10);
        expect(seen).toEqual([1, 2, 20]);
    });

    test("a post's write is shown at once, loading, and kept when the post settles", () => {
        const { request, take } = requests();
        const cart = c.task(["a"]);
        const seen = [];
        c.effect((c) => { seen.push(c.get(cart).join(",")); });
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        expect(c.peek(cart)).toEqual(["a", "b"]);
        expect(cart.is(Status.Loading)).toBe(true);
        take("b").ok();
        expect(c.peek(cart)).toEqual(["a", "b"]);
        expect(cart.is(Status.Loading)).toBe(false);
        /** The settle notifies too, so a reader sees the loading end. */
        expect(seen).toEqual(["a", "a,b", "a,b"]);
    });

    test("a failed post takes its write back", () => {
        const { request, take } = requests();
        const cart = c.task(["a"]);
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        expect(failed(take("b")).error.message).toBe("offline");
        expect(c.peek(cart)).toEqual(["a"]);
        expect(cart.is(Status.Loading)).toBe(false);
    });

    test("the server's answer takes the place of the post's guess", async () => {
        let answer;
        const cart = c.task([]);
        c.post((c) => {
            c.set(cart, (l) => [...l, { id: null, name: "pen" }]);
            c.suspend(new Promise((resolve) => { answer = resolve; }), (saved) => {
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
        const qty = c.task(1);
        const shown = () => c.peek(qty);
        c.post((c) => {
            c.set(qty, (n) => n + 1);
            request(c, "A", (n) => c.set(qty, n));
        });
        c.post((c) => {
            c.set(qty, (n) => n + 1);
            request(c, "B");
        });
        expect(shown()).toBe(3);
        take("A").ok(2);
        expect(shown()).toBe(3);
        failed(take("B"));
        expect(shown()).toBe(2);
        expect(qty.is(Status.Loading)).toBe(false);
    });

    test("a plain write while a post is unsettled joins its order, and outlives the post", () => {
        const { request, take } = requests();
        const qty = c.task(1);
        c.post((c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        c.set(qty, 10);
        expect(c.peek(qty)).toBe(10);
        failed(take("A"));
        expect(c.peek(qty)).toBe(10);
        expect(qty.is(Status.Loading)).toBe(false);
    });

    test("a refresh does not reset it, during a post or after", () => {
        const { request, take } = requests();
        const cart = c.task(["a"]);
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        c.refresh(cart);
        take("b").ok();
        expect(c.peek(cart)).toEqual(["a", "b"]);
        c.refresh(cart);
        expect(c.peek(cart)).toEqual(["a", "b"]);
    });

    test("a task that suspends on it waits for the settled value", async () => {
        const { request, take } = requests();
        const cart = c.task(["a"]);
        const size = c.task((c) => { c.suspend(cart, (l) => l.length); });
        const seen = [];
        c.effect((c) => { seen.push([c.get(size), size.is(Status.Loading)]); });
        await tick();
        c.post((c) => {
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

    test("a bound compute and a bound effect read it", () => {
        const cart = c.task(["a"]);
        const size = c.compute(cart, (l) => l.length);
        const seen = [];
        c.effect(cart, (l) => { seen.push(l.length); });
        c.set(cart, (l) => [...l, "b"]);
        expect(c.peek(size)).toBe(2);
        expect(seen).toEqual([1, 2]);
    });

    test("one made in a root is owned by it, and disposed with it", () => {
        let count;
        const seen = [];
        const app = root((c) => {
            count = c.task(1);
            c.effect(count, (n) => { seen.push(n); });
        });
        c.set(count, 2);
        expect(seen).toEqual([1, 2]);
        c.dispose(app);
        expect(count.is(Status.Disposed)).toBe(true);
    });

    test("one made on the global c has no owner, and outlives a root that reads it", () => {
        const count = c.task(1);
        const seen = [];
        const app = root((c) => {
            c.effect(count, (n) => { seen.push(n); });
        });
        c.dispose(app);
        c.set(count, 2);
        expect(c.peek(count)).toBe(2);
        expect(count.is(Status.Disposed)).toBe(false);
        expect(seen).toEqual([1]);
    });

    test("a function is a fn, not a value: c.task(() => fn) holds one", () => {
        const fn = () => 1;
        const held = c.task(() => fn);
        expect(c.peek(held)).toBe(fn);
    });

    test("is collected like a signal once nothing holds it", async () => {
        let free, read;
        (() => {
            free = new WeakRef(c.task(1));
            const count = c.task(1);
            read = new WeakRef(count);
            const app = root((c) => {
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
            const cart = c.task(["a"]);
            ref = new WeakRef(cart);
            c.post((c) => {
                c.set(cart, (l) => [...l, "b"]);
                request(c, "b");
            });
        })();
        take("b").ok();
        await expectCollected([ref]);
    });
});

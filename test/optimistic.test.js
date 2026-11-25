import { describe, test, expect, expectCollected } from "#test-runner";
import { optimistic, root, c, LOADING, DISPOSED } from "#anod";

/* optimistic(value): a value that changes only by writes. A post's    */
/* write is shown on top of it until the post settles.                 */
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

describe("optimistic()", () => {
    test("holds its value, and is not loading", () => {
        const cart = optimistic(["a"]);
        expect(cart.get()).toEqual(["a"]);
        expect(cart.is(LOADING)).toBe(false);
    });

    test("a plain write is its value, and an updater gets the current one", () => {
        const count = optimistic(1);
        const seen = [];
        c.effect((c) => { seen.push(c.val(count)); });
        c.set(count, 2);
        c.set(count, (n) => n * 10);
        expect(seen).toEqual([1, 2, 20]);
    });

    test("a post's write is shown at once, loading, and kept when the post settles", () => {
        const { request, take } = requests();
        const cart = optimistic(["a"]);
        const seen = [];
        c.effect((c) => { seen.push(c.val(cart).join(",")); });
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        expect(cart.get()).toEqual(["a", "b"]);
        expect(cart.is(LOADING)).toBe(true);
        take("b").ok();
        expect(cart.get()).toEqual(["a", "b"]);
        expect(cart.is(LOADING)).toBe(false);
        /** The settle notifies too, so a reader sees the loading end. */
        expect(seen).toEqual(["a", "a,b", "a,b"]);
    });

    test("a failed post takes its write back", () => {
        const { request, take } = requests();
        const cart = optimistic(["a"]);
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        expect(failed(take("b")).error.message).toBe("offline");
        expect(cart.get()).toEqual(["a"]);
        expect(cart.is(LOADING)).toBe(false);
    });

    test("the server's answer takes the place of the post's guess", async () => {
        let answer;
        const cart = optimistic([]);
        c.post(async (c) => {
            c.set(cart, (l) => [...l, { id: null, name: "pen" }]);
            const saved = await c.suspend(new Promise((resolve) => { answer = resolve; }));
            c.set(cart, (l) => l.map((item) => item.id === null ? saved : item));
        });
        expect(cart.get()).toEqual([{ id: null, name: "pen" }]);
        answer({ id: 7, name: "pen" });
        await tick();
        expect(cart.get()).toEqual([{ id: 7, name: "pen" }]);
        expect(cart.is(LOADING)).toBe(false);
    });

    test("of two posts, the one that fails is taken back and the other kept", () => {
        const { request, take } = requests();
        const qty = optimistic(1);
        const shown = () => qty.get();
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
        expect(qty.is(LOADING)).toBe(false);
    });

    test("a plain write while a post is unsettled joins its order, and outlives the post", () => {
        const { request, take } = requests();
        const qty = optimistic(1);
        c.post((c) => {
            c.set(qty, 2);
            request(c, "A");
        });
        c.set(qty, 10);
        expect(qty.get()).toBe(10);
        failed(take("A"));
        expect(qty.get()).toBe(10);
        expect(qty.is(LOADING)).toBe(false);
    });

    test("a refresh does not reset it, during a post or after", () => {
        const { request, take } = requests();
        const cart = optimistic(["a"]);
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        cart.refresh();
        take("b").ok();
        expect(cart.get()).toEqual(["a", "b"]);
        cart.refresh();
        expect(cart.get()).toEqual(["a", "b"]);
    });

    test("a task that suspends on it waits for the settled value", async () => {
        const { request, take } = requests();
        const cart = optimistic(["a"]);
        const size = c.task(async (c) => (await c.suspend(cart)).length);
        const seen = [];
        c.effect((c) => { seen.push([c.val(size), size.is(LOADING)]); });
        await tick();
        c.post((c) => {
            c.set(cart, (l) => [...l, "b"]);
            request(c, "b");
        });
        await tick();
        take("b").ok();
        await tick();
        expect(seen).toEqual([[void 0, true], [1, false], [1, true], [2, false]]);
    });

    test("a bound compute and a bound effect read it", () => {
        const cart = optimistic(["a"]);
        const size = c.compute(cart, (l) => l.length);
        const seen = [];
        c.effect(cart, (l) => { seen.push(l.length); });
        c.set(cart, (l) => [...l, "b"]);
        expect(size.get()).toBe(2);
        expect(seen).toEqual([1, 2]);
    });

    test("one made in a root has no owner, and outlives the root", () => {
        let count;
        const seen = [];
        const app = root((c) => {
            count = optimistic(1);
            c.effect(count, (n) => { seen.push(n); });
        });
        app.dispose();
        c.set(count, 2);
        expect(count.get()).toBe(2);
        expect(count.is(DISPOSED)).toBe(false);
        expect(seen).toEqual([1]);
    });

    test("is collected like a signal once nothing holds it", async () => {
        let free, read;
        (() => {
            free = new WeakRef(optimistic(1));
            const count = optimistic(1);
            read = new WeakRef(count);
            const app = root((c) => {
                c.effect((c) => { c.val(count); });
            });
            app.dispose();
        })();
        await expectCollected([free, read]);
    });

    test("is collected once a post on it has settled", async () => {
        let ref;
        const { request, take } = requests();
        (() => {
            const cart = optimistic(["a"]);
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

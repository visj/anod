import { describe, test, expect } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import { FLAG_STALE, FLAG_SHIELD, TRACKING } from "#anod-internal";
import type { Effect } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe("is()", () => {
    test("reads back EAGER; LAZY only applies at creation, and reads as false", () => {
        const s = c.signal(1);
        const plain = c.compute((cx) => cx.get(s));
        const eager = c.compute((cx) => cx.get(s), void 0, Mode.Eager);
        const deferred = c.compute((cx) => cx.get(s), void 0, Mode.Lazy);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect([plain.is(Mode.Eager), plain.is(Mode.Lazy)]).toEqual([false, false]);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect(eager.is(Mode.Eager)).toBe(true);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect(deferred.is(Mode.Lazy)).toBe(false);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect(eager.is(Mode.Lazy)).toBe(false);
    });

    test("TRACKING: a node tracks its deps unless it is STABLE", () => {
        const s = c.signal(1);
        const plain = c.compute((cx) => cx.get(s));
        const stable = c.compute((cx) => cx.get(s), void 0, Mode.Stable);
        expect(plain.is(TRACKING)).toBe(true);
        expect(stable.is(TRACKING)).toBe(false);
    });

    test("JavaScript can pass several options at creation", () => {
        const s = c.signal(1);
        const n = c.compute((cx) => cx.get(s), void 0, Mode.Stable | Mode.Eager);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect([n.is(TRACKING), n.is(Mode.Eager), n.is(Mode.Lazy)]).toEqual([false, true, false]);
    });

    test("a bound node never tracks", () => {
        const s = c.signal(1);
        const n = c.compute(s, (v) => v + 1);
        let inside;
        c.effect(s, (v, cx) => {
            inside = cx.is(TRACKING);
        });
        expect(n.is(TRACKING)).toBe(false);
        expect(inside).toBe(false);
    });

    test("a disposed node is not tracking", () => {
        const s = c.signal(1);
        const n = c.compute((cx) => cx.get(s));
        c.dispose(n);
        expect(n.is(TRACKING)).toBe(false);
    });

    test("works on c inside the node's own callback", () => {
        const s = c.signal(1);
        let seen;
        const n = c.compute((cx) => {
            seen = [cx.is(TRACKING), cx.is(Status.Disposed)];
            return cx.get(s);
        });
        c.peek(n);
        expect(seen).toEqual([true, false]);
    });

    test("DISPOSED on computes, effects and roots", () => {
        let child!: Effect;
        const r = c.root((cx) => {
            child = cx.effect(() => {});
        });
        const n = c.compute(() => 1);
        expect([r.is(Status.Disposed), child.is(Status.Disposed), n.is(Status.Disposed)]).toEqual([false, false, false]);
        c.dispose(n);
        c.dispose(r);
        expect([r.is(Status.Disposed), child.is(Status.Disposed), n.is(Status.Disposed)]).toEqual([true, true, true]);
    });

    test("ERROR on a compute that threw, cleared when it recovers", () => {
        const s = c.signal(1);
        const n = c.compute((cx) => {
            if (cx.get(s) > 1) {
                throw new Error("boom");
            }
            return cx.get(s);
        });
        expect(n.is(Status.Error)).toBe(false);
        c.set(s, 2);
        c.peek(n);
        expect(n.is(Status.Error)).toBe(true);
        c.set(s, 1);
        c.peek(n);
        expect(n.is(Status.Error)).toBe(false);
    });

    test("LOADING on a task while it waits, then cleared", async () => {
        let resolve!: (value?: unknown) => void;
        const t = c.task((cx) => { cx.suspend(new Promise((r) => (resolve = r)), (v) => v); });
        expect(t.is(Status.Loading)).toBe(true);
        resolve(5);
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
        expect(c.peek(t)).toBe(5);
    });

    test("LOADING on a channel a post has written, until the post settles, and ERROR once the post fails", async () => {
        const t = c.channel(1);
        let reject!: (error?: unknown) => void;
        const errors: string[] = [];
        const r = c.root((r) => {
            r.recover((err) => { errors.push((err.error as Error).message); });
            r.post(t, (cx) => {
                cx.set(t, 2);
                cx.suspend((_, rej) => (reject = rej));
            });
        });
        expect([t.is(Status.Loading), c.peek(t)]).toEqual([true, 2]);
        reject(new Error("failed"));
        await settle();
        expect(t.is(Status.Loading)).toBe(false);
        /** The post's write is taken back, and the channel holds the error, which no owner's recover sees. */
        const seen: unknown[] = [];
        const e = c.effect((cx) => { seen.push(cx.error(t)); });
        expect(t.is(Status.Error)).toBe(true);
        expect(seen[0] instanceof Defect && seen[0].error.message).toBe("failed");
        /** The global c.error() reads the same Defect; c.peek() the value from before the post. */
        expect(c.error(t)).toBe(seen[0]);
        expect(c.peek(t)).toBe(1);
        expect(errors).toEqual([]);
        /** A write made after the failure clears it. */
        c.set(t, 3);
        expect([t.is(Status.Error), c.peek(t), seen.length, seen[1]]).toEqual([false, 3, 2, null]);
        c.dispose(e);
        c.dispose(r);
    });

    test("a plain signal has no options or states", () => {
        const s = c.signal(1);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect([s.is(Mode.Stable), s.is(Status.Disposed), s.is(Status.Loading), s.is(Status.Error)]).toEqual([false, false, false, false]);
    });

    test("a combined flag is true when any of its bits is set", async () => {
        let resolve!: (value?: unknown) => void;
        const t = c.task((cx) => { cx.suspend(new Promise((r) => (resolve = r)), (v) => v); });
        expect(t.is(Status.Loading | Status.Error)).toBe(true);
        resolve(1);
        await settle();
        expect(t.is(Status.Loading | Status.Error)).toBe(false);
    });

    test("a flag that is not an option or a state reads as false", () => {
        const s = c.signal(1);
        const n = c.compute((cx) => cx.get(s));
        c.peek(n);
        c.set(s, 2);
        /** n is stale now, but FLAG_STALE is internal. */
        expect(n.is(FLAG_STALE)).toBe(false);
        /** REFUSE and PANIC are Defect types (1 and 2), not flags. */
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect(n.is(Defect.Refuse)).toBe(false);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect(n.is(Defect.Panic)).toBe(false);
        const r = c.root(() => {});
        expect(r.is(FLAG_SHIELD)).toBe(false);
    });

    test("nodes have no option setters and no state getters", () => {
        /** Reads a member by a name the type does not know of. */
        const member = (o: object, name: string) => (o as Record<string, unknown>)[name];
        const n = c.compute(() => 1);
        const e = c.effect(() => {});
        const r = c.root(() => {});
        for (const name of ["stable", "weak", "eager"]) {
            expect(member(n, name)).toBeUndefined();
            expect(member(e, name)).toBeUndefined();
        }
        expect("disposed" in n).toBe(false);
        expect("disposed" in e).toBe(false);
        expect("disposed" in r).toBe(false);
        /** c.loading() and c.error() are a context's checks of a sender,
         *  which a compute and an effect are; a root and the global c
         *  have them too, as readers that do not subscribe. */
        for (const name of ["loading", "error"]) {
            expect(typeof member(n, name)).toBe("function");
            expect(typeof member(e, name)).toBe("function");
            expect(typeof member(r, name)).toBe("function");
            expect(typeof member(c, name)).toBe("function");
        }
    });

    test("TRACKING on effects and subscriptions: a dynamic effect tracks; STABLE, bound and subscriptions do not", () => {
        const s = c.signal(0);
        const inside: boolean[] = [];
        const nodes = [
            c.effect((cx) => { cx.get(s); }),
            c.effect((cx) => { cx.get(s); }, Mode.Stable),
            c.effect(s, () => {}),
            c.subscribe(s, () => {})
        ];
        c.effect((cx) => { inside.push(cx.is(TRACKING)); }, Mode.Stable);
        expect(nodes.map((n) => n.is(TRACKING))).toEqual([true, false, false, false]);
        /** Not even in its first run, when it subscribes. */
        expect(inside).toEqual([false]);
        expect(s.is(TRACKING)).toBe(false);
    });

    test("STABLE and TRACKING share a bit: is(STABLE) reads as is(TRACKING)", () => {
        const s = c.signal(0);
        const stable = c.compute((cx) => cx.get(s), void 0, Mode.Stable);
        const dynamic = c.compute((cx) => cx.get(s));
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect([stable.is(Mode.Stable), dynamic.is(Mode.Stable)]).toEqual([false, true]);
    });

    test("EAGER on an effect does nothing and reads back as false; a subscription takes no options", () => {
        const s = c.signal(0);
        // @ts-expect-error: an unbound effect takes no Mode.Eager; this pins that it's ignored
        const e = c.effect((cx) => { cx.get(s); }, Mode.Eager);
        /** A subscription's third argument is its args. */
        const a = c.subscribe(s, () => {}, Mode.Eager);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect([e.is(Mode.Eager), a.is(Mode.Eager)]).toEqual([false, false]);
    });

    test("sync nodes never read as LOADING, nor ERROR or DISPOSED when fresh", () => {
        const s = c.signal(1);
        const n = c.compute((cx) => cx.get(s));
        let pending;
        const e = c.effect((cx) => {
            cx.get(n);
            pending = cx.loading();
        });
        const a = c.subscribe(s, () => {});
        for (const node of [n, e, a]) {
            expect([node.is(Status.Loading), node.is(Status.Error), node.is(Status.Disposed)]).toEqual([false, false, false]);
        }
        expect(s.is(Status.Loading)).toBe(false);
        /** c.loading() with no argument asks whether any dep is loading. */
        expect(pending).toBe(false);
    });

    test("a compute that failed, once disposed, reads DISPOSED and not ERROR", () => {
        const s = c.signal(1);
        const n = c.compute((cx) => { throw cx.get(s); });
        expect(n.is(Status.Error)).toBe(true);
        c.dispose(n);
        expect(n.is(Status.Disposed)).toBe(true);
        expect(n.is(Status.Error)).toBe(false);
    });
});

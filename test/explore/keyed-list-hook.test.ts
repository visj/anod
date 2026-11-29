import { describe, test, expect, isFatal, errorsOf } from "#test-runner";
import { c, Effect, Root, connect, addOwned, startRoot, startEffect, FLAG_BOUND, TYPE_OWNER, FLAG_DISPOSED, Status } from "#anod-internal";
import type { EffectContext, Owner, RootContext, Signal } from "#anod-internal";

/** An item: its root, and the signal that holds its index in the list. */
interface Item { root: Root; index: Signal<number> }

/** The list node: a bound effect that is its own context, with its key, render fn and items. */
interface List<T = unknown> extends Effect, EffectContext {
    _key(value: T): unknown;
    _render(rc: RootContext, value: T, index: Signal<number>): void;
    _items: Map<unknown, Item>;
}

type ListConstructor = new <T>(owner: Owner, list: Signal<T[]>, key: (value: T) => unknown, render: List<T>["_render"]) => List<T>;

/**
 * Spike, design C: the keyed list of keyed-list.test.js, with its items
 * kept in the list's _owned. Then a freeze reaches them, and the list is
 * queued ahead of their effects, as an owner with children is. A re-run
 * would dispose them, so the list decides what its re-run tears down,
 * through a hook anod does not have yet. Skipped until it does. The hook,
 * as tried (all of these pass with it, and so does the full suite):
 *
 *     // clearRun()
 *     let owned = owner._owned !== null ? owner._clearOwned() : null;
 *
 *     RootProto._clearOwned = EffectProto._clearOwned = function () {
 *         return clearOwned(this);
 *     };
 *
 * The override below tells a re-run from a disposal by FLAG_DISPOSED,
 * which _dispose() sets before it tears down.
 */
function ListEffect<T>(this: List<T>, owner: Owner, list: Signal<T[]>, key: (value: T) => unknown, render: List<T>["_render"]) {
    Effect.call(this, FLAG_BOUND, reconcile, list, owner, void 0);
    this._key = key;
    this._render = render;
    this._items = new Map();
}
ListEffect.prototype = Object.create(Effect.prototype);
ListEffect.prototype.constructor = ListEffect;
ListEffect.prototype._clearOwned = function (this: List) {
    /** A re-run keeps the items; only the disposal tears them down. */
    if (!(this._flag & FLAG_DISPOSED)) {
        return null;
    }
    let error = null;
    let owned = this._owned!;
    while (owned.length > 0) {
        let err = owned.pop()!._dispose();
        if (error === null) {
            error = err;
        }
    }
    this._items = new Map();
    return error;
};

function reconcile(values: unknown[], cx: EffectContext) {
    /** A sync effect's context is the node itself: here, the list. */
    let list = cx as List;
    let prev = list._items;
    let next = new Map();
    for (let i = 0; i < values.length; i++) {
        let value = values[i];
        let k = list._key(value);
        let item = prev.get(k);
        if (item !== void 0) {
            prev.delete(k);
            c.set(item.index, i);
        } else {
            let index = c.signal(i);
            let r = new Root();
            r._owner = list;
            r._level = list._level;
            /** Design C keeps the item roots in the list's _owned, which types only receivers. */
            addOwned(list, r as unknown as Effect);
            startRoot(r, (rc) => list._render(rc, value, index));
            item = { root: r, index };
        }
        next.set(k, item);
    }
    let error: unknown = null;
    prev.forEach((item) => {
        let err = item.root._dispose();
        /** Design C: the item roots are in _owned. */
        let i = (list._owned as unknown[]).lastIndexOf(item.root);
        if (i !== -1) {
            list._owned!.splice(i, 1);
        }
        if (error === null) {
            error = err;
        }
    });
    list._items = next;
    if (error !== null) {
        throw error;
    }
}

/** The owner is a root or a bound effect's context: in the source, both are the node itself. */
function For<T>(context: RootContext, list: Signal<T[]>, key: (value: T) => unknown, render: List<T>["_render"]): List<T> {
    let owner = context as unknown as Owner;
    /** A constructor function: TypeScript can't type `new` on one. */
    let node = new (ListEffect as unknown as ListConstructor)(owner, list, key, render);
    node._dep1slot = connect(list, node, -1);
    node._level = owner._level + 1;
    node._owned = [];
    if (owner._type & TYPE_OWNER) {
        addOwned(owner, node);
    }
    startEffect(node);
    return node;
}

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe.skip("keyed list spike, design C (hook)", () => {
    test("items survive the list's re-runs: only added and removed keys create and dispose", () => {
        const todos = c.signal([{ id: 1 }, { id: 2 }]);
        const log: string[] = [];
        const r = c.root((r) => {
            For(r, todos, (t) => t.id, (rc, todo) => {
                log.push("create " + todo.id);
                rc.cleanup(() => log.push("dispose " + todo.id));
            });
        });
        expect(log).toEqual(["create 1", "create 2"]);
        c.set(todos, [{ id: 1 }, { id: 2 }, { id: 3 }]);
        expect(log).toEqual(["create 1", "create 2", "create 3"]);
        c.set(todos, [{ id: 3 }, { id: 1 }]);
        expect(log).toEqual(["create 1", "create 2", "create 3", "dispose 2"]);
        c.dispose(r);
    });

    test("a reorder keeps each item and updates its index signal", () => {
        const items = c.signal(["a", "b", "c"]);
        const seen: Record<string, number> = {};
        const r = c.root((r) => {
            For(r, items, (x) => x, (rc, x, index) => {
                rc.effect(index, (i) => { seen[x] = i; });
            });
        });
        expect(seen).toEqual({ a: 0, b: 1, c: 2 });
        c.set(items, ["c", "a", "b"]);
        expect(seen).toEqual({ a: 1, b: 2, c: 0 });
        c.dispose(r);
    });

    test("an item reacts to its own signals without re-running the list", () => {
        const counts = [c.signal(0), c.signal(0)];
        const items = c.signal([0, 1]);
        let listRuns = 0;
        const seen: string[] = [];
        const r = c.root((r) => {
            For(r, items, (x) => x, (rc, x) => {
                listRuns++;
                rc.effect(counts[x], (n) => { seen.push(x + ":" + n); });
            });
        });
        expect(listRuns).toBe(2);
        c.set(counts[1], 5);
        expect(seen).toEqual(["0:0", "1:0", "1:5"]);
        expect(listRuns).toBe(2);
        c.dispose(r);
    });

    test("an item's error goes to the list's recover handlers", () => {
        const bad = c.signal(false);
        const caught: string[] = [];
        const r = c.root((r) => {
            const list = For(r, c.signal([1]), (x) => x, (rc) => {
                rc.effect(bad, (b) => {
                    if (b) {
                        throw new Error("item failed");
                    }
                });
            });
            list.recover((e) => { caught.push("list: " + (e.error as Error).message); });
            r.recover((e) => { caught.push("root: " + (e.error as Error).message); });
        });
        c.set(bad, true);
        expect(caught).toEqual(["list: item failed"]);
        c.dispose(r);
    });

    test("an item's error the list doesn't handle goes on to the outer root", () => {
        const bad = c.signal(false);
        const caught: string[] = [];
        const r = c.root((r) => {
            For(r, c.signal([1]), (x) => x, (rc) => {
                rc.effect(bad, (b) => {
                    if (b) {
                        throw new Error("item failed");
                    }
                });
            });
            r.recover((e) => { caught.push("root: " + (e.error as Error).message); });
        });
        c.set(bad, true);
        expect(caught).toEqual(["root: item failed"]);
        c.dispose(r);
    });

    test("disposing the outer root disposes every item, last first, before the list's own cleanups", () => {
        const log: string[] = [];
        let list!: List<number>;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            list = For(r, c.signal([1, 2]), (x) => x, (rc, x) => {
                rc.cleanup(() => log.push("item " + x));
            });
            list.cleanup(() => log.push("list"));
        });
        c.dispose(r);
        expect(log).toEqual(["item 2", "item 1", "list", "root"]);
        expect(list.is(Status.Disposed)).toBe(true);
    });

    test("a re-run of the outer owner disposes the list and its items", () => {
        const page = c.signal(1);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect(page, (p, c) => {
                For(c, c.signal(["x", "y"]), (x) => x, (rc, x) => {
                    log.push("create " + p + x);
                    rc.cleanup(() => log.push("dispose " + p + x));
                });
            });
        });
        c.set(page, 2);
        expect(log).toEqual([
            "create 1x", "create 1y",
            "dispose 1y", "dispose 1x",
            "create 2x", "create 2y"
        ]);
        c.dispose(r);
    });

    test("a removed item's effect doesn't run again when its signal changes in the same batch", () => {
        const items = c.signal([1, 2]);
        const value = c.signal(0);
        const seen: string[] = [];
        const r = c.root((r) => {
            For(r, items, (x) => x, (rc, x) => {
                rc.effect(value, (v) => { seen.push(x + ":" + v); });
            });
        });
        c.batch(() => {
            c.set(items, [1]);
            c.set(value, 1);
        });
        expect(seen).toEqual(["1:0", "2:0", "1:1"]);
        c.dispose(r);
    });

    test("a removed item's effect doesn't run again when its signal is written first", () => {
        const items = c.signal([1, 2]);
        const value = c.signal(0);
        const seen: string[] = [];
        const r = c.root((r) => {
            For(r, items, (x) => x, (rc, x) => {
                rc.effect(value, (v) => { seen.push(x + ":" + v); });
            });
        });
        c.batch(() => {
            c.set(value, 1);
            c.set(items, [1]);
        });
        expect(seen).toEqual(["1:0", "2:0", "1:1"]);
        c.dispose(r);
    });

    test("c.fatal() inside an item ends the whole tree", () => {
        const boom = c.signal(false);
        let r!: Root;
        let caught = null;
        try {
            r = c.root((r) => {
                For(r, c.signal([1]), (x) => x, (rc) => {
                    rc.effect(boom, (b, c) => {
                        if (b) {
                            c.fatal("item");
                        }
                    });
                });
            });
            c.set(boom, true);
        } catch (err) {
            caught = err;
        }
        expect(isFatal(caught)).toBe(true);
        expect(errorsOf(caught)).toEqual(["item"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a shielded item holds the list's re-run until it ends", async () => {
        const items = c.signal([1]);
        let release!: () => void;
        const log: string[] = [];
        const r = c.root((r) => {
            For(r, items, (x) => x, (rc, x) => {
                rc.spawn((c) => {
                    c.shield(true);
                    log.push("start " + x);
                    c.suspend(new Promise<void>((res) => { release = res; }), () => {
                        log.push("end " + x);
                    });
                });
            });
        });
        c.set(items, [1, 2]);
        expect(log).toEqual(["start 1"]);
        release();
        await settle();
        expect(log).toEqual(["start 1", "end 1", "start 2"]);
        c.dispose(r);
    });
});

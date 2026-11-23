import { describe, describeSrc, test, expect, expectCollected, isFatal, errorsOf } from "#test-runner";
import { signal, root, batch, c, PANIC, FATAL, DEFER, STABLE, EAGER, DISPOSED, LOADING, TRACKING } from "#anod";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function catchOf(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** What a thrown value says: a Defect's error message or value. */
function said(err) {
    const e = err !== null && typeof err === "object" && "error" in err ? err.error : err;
    return e instanceof Error ? e.message : e;
}

/** A fake event source: listeners added and removed, as on a DOM node. */
function source() {
    const fns = [];
    return {
        add(fn) {
            fns.push(fn);
        },
        remove(fn) {
            const i = fns.indexOf(fn);
            if (i !== -1) {
                fns.splice(i, 1);
            }
        },
        emit(v) {
            fns.slice().forEach((fn) => fn(v));
        },
        count() {
            return fns.length;
        }
    };
}

/** How many receivers a sender has. */
const subs = (s) => (s._sub1 !== null ? 1 : 0) + (s._subs !== null ? s._subs.length / 2 : 0);

describe("lists of item effects", () => {
    /** README, Effect: effects own the nodes they create; c.cleanup():
     *  children are disposed before the owner's cleanups, on re-run. */
    test("a list effect that re-creates one effect per item: each item's cleanup runs once per replacement", () => {
        const items = signal([1, 2, 3]);
        const log = [];
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        log.push("run" + it);
                        c.cleanup(() => log.push("clean" + it));
                    });
                }
            });
        });
        log.length = 0;
        c.set(items, [2, 3, 4]);
        expect(log).toEqual(["clean3", "clean2", "clean1", "run2", "run3", "run4"]);
        log.length = 0;
        c.set(items, []);
        expect(log).toEqual(["clean4", "clean3", "clean2"]);
    });

    /** README, c.cleanup(): a listener added in a run is removed in its
     *  cleanup, on re-run and on dispose. */
    test("items that add a listener in their run: the listener count follows the list, and is zero after unmount", () => {
        const items = signal([1, 2, 3]);
        const src = source();
        const seen = [];
        const app = root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        const fn = (v) => seen.push(it + ":" + v);
                        src.add(fn);
                        c.cleanup(() => src.remove(fn));
                    });
                }
            });
        });
        expect(src.count()).toBe(3);
        c.set(items, [1]);
        expect(src.count()).toBe(1);
        c.set(items, [1, 2, 3, 4, 5]);
        expect(src.count()).toBe(5);
        src.emit("x");
        expect(seen.length).toBe(5);
        app.dispose();
        expect(src.count()).toBe(0);
    });

    /** README, Effect: a re-run disposes the children of the previous run;
     *  a disposed child never runs again for a signal it read. */
    test("old item effects never run again for a signal they read after the list re-renders", () => {
        const items = signal(["a", "b"]);
        const sel = signal("a");
        const log = [];
        root((c) => {
            c.effect((c) => {
                const list = c.val(items);
                for (const it of list) {
                    c.effect((c) => {
                        log.push(it + (c.val(sel) === it ? "*" : ""));
                    });
                }
            });
        });
        c.set(items, ["c", "d"]);
        log.length = 0;
        c.set(sel, "c");
        expect(log.sort()).toEqual(["c*", "d"]);
    });

    /** README, Effect: an effect re-runs when what it reads changes, and owns
     *  what it creates. Items that each own a compute and an effect. */
    test("item effects owning a compute and an effect: one write updates each item once, re-render disposes all", () => {
        const items = signal([1, 2]);
        const factor = signal(10);
        const out = {};
        const log = [];
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        const scaled = c.compute((c) => it * c.val(factor));
                        c.effect((c) => {
                            out[it] = c.val(scaled);
                            c.cleanup(() => log.push("action" + it));
                        });
                        c.cleanup(() => log.push("item" + it));
                    });
                }
            });
        });
        expect(out).toEqual({ 1: 10, 2: 20 });
        c.set(factor, 2);
        expect(out).toEqual({ 1: 2, 2: 4 });
        expect(log.sort()).toEqual(["action1", "action2"]);
        log.length = 0;
        c.set(items, [3]);
        expect(log).toEqual(["action2", "item2", "action1", "item1"]);
        expect(out[3]).toBe(6);
    });

    /** README, Effect: the root or effect that creates a node disposes it.
     *  An item effect made through the root's context from inside the list
     *  effect's run belongs to the root, and can be disposed alone. */
    test("a keyed list that keeps item effects across re-renders: removed keys are disposed once, kept ones never re-created", () => {
        const keys = signal(["a", "b", "c"]);
        const log = [];
        const rows = new Map();
        let app;
        app = root((r) => {
            r.effect((c) => {
                const next = c.val(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        row.dispose();
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        rows.set(k, r.effect((c) => {
                            log.push("mount " + k);
                            c.cleanup(() => log.push("unmount " + k));
                        }));
                    }
                }
            });
        });
        expect(log).toEqual(["mount a", "mount b", "mount c"]);
        log.length = 0;
        c.set(keys, ["a", "c", "d"]);
        expect(log).toEqual(["mount d", "unmount b"]);
        log.length = 0;
        c.set(keys, ["d"]);
        expect(log.sort()).toEqual(["unmount a", "unmount c"]);
        log.length = 0;
        app.dispose();
        expect(log).toEqual(["unmount d"]);
    });

    /** README, Root: a root made inside a run is its own tree. Each row is a
     *  root, disposed by the list when its key goes and by the list's
     *  cleanup on unmount. */
    test("rows as child roots disposed from the list's run and its cleanup: each row's cleanup runs once", () => {
        const keys = signal([1, 2, 3]);
        const tick = signal(0);
        const log = [];
        const app = root((c) => {
            const rows = new Map();
            c.cleanup(() => {
                for (const row of rows.values()) {
                    row.dispose();
                }
            });
            c.effect((c) => {
                const next = c.val(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        row.dispose();
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        rows.set(k, root((r) => {
                            r.effect((c) => {
                                log.push("run" + k + ":" + c.val(tick));
                                c.cleanup(() => log.push("clean" + k));
                            });
                        }));
                    }
                }
            });
        });
        c.set(keys, [2, 4]);
        expect(log).toEqual(["run1:0", "run2:0", "run3:0", "run4:0", "clean1", "clean3"]);
        log.length = 0;
        c.set(tick, 1);
        expect(log.sort()).toEqual(["clean2", "clean4", "run2:1", "run4:1"]);
        log.length = 0;
        app.dispose();
        expect(log.sort()).toEqual(["clean2", "clean4"]);
        log.length = 0;
        c.set(tick, 2);
        expect(log).toEqual([]);
    });
});

describe("conditional subtrees", () => {
    /** README, Effect: "allow.set(false); // prints 'disposing logger',
     *  inner effect disposed". */
    test("show/hide toggled many times: the inner effect's listener is added and removed in step", () => {
        const show = signal(false);
        const src = source();
        const log = [];
        root((c) => {
            c.effect(show, (on, c) => {
                if (on) {
                    c.effect((c) => {
                        const fn = () => log.push("click");
                        src.add(fn);
                        c.cleanup(() => src.remove(fn));
                    });
                }
            });
        });
        for (let i = 0; i < 10; i++) {
            c.set(show, true);
            expect(src.count()).toBe(1);
            c.set(show, false);
            expect(src.count()).toBe(0);
        }
        src.emit();
        expect(log).toEqual([]);
    });

    /** README, Effect: an inner effect is disposed when its owner re-runs
     *  without making it again; it does not run for the write that hid it. */
    test("an inner effect reading the same signal that hides it never runs for the hiding write", () => {
        const user = signal({ name: "a" });
        const log = [];
        root((c) => {
            c.effect((c) => {
                if (c.val(user) !== null) {
                    c.effect((c) => {
                        log.push(c.val(user).name);
                    });
                }
            });
        });
        c.set(user, null);
        expect(log).toEqual(["a"]);
        c.set(user, { name: "b" });
        expect(log).toEqual(["a", "b"]);
    });

    /** README, Root: a root made in a run is independent; disposed from a
     *  cleanup of the effect that made it, it goes with each toggle. */
    test("a conditional child root made in an effect and disposed in its cleanup", () => {
        const show = signal(true);
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect(show, (on, c) => {
                if (on) {
                    const sub = root((r) => {
                        r.effect((c) => {
                            log.push("run" + c.val(s));
                            c.cleanup(() => log.push("clean"));
                        });
                    });
                    c.cleanup(() => sub.dispose());
                }
            });
        });
        c.set(s, 1);
        c.set(show, false);
        c.set(s, 2);
        c.set(show, true);
        expect(log).toEqual(["run0", "clean", "run1", "clean", "run2"]);
    });

    /** README, c.cleanup(): teardown on re-run is abort, finalizers,
     *  children, cleanups; nested three levels. */
    test("a three-level conditional tree hidden at the top: deepest cleanups first, each once", () => {
        const show = signal(true);
        const log = [];
        root((c) => {
            c.effect(show, (on, c) => {
                if (!on) {
                    return;
                }
                c.cleanup(() => log.push("page"));
                c.effect((c) => {
                    c.cleanup(() => log.push("list"));
                    c.effect((c) => {
                        c.cleanup(() => log.push("row1"));
                    });
                    c.effect((c) => {
                        c.cleanup(() => log.push("row2"));
                    });
                });
                c.effect((c) => {
                    c.cleanup(() => log.push("footer"));
                });
            });
        });
        c.set(show, false);
        expect(log).toEqual(["footer", "row2", "row1", "list", "page"]);
        c.set(show, true);
        c.set(show, false);
        expect(log.length).toBe(10);
    });
});

describe("an item effect that disposes itself", () => {
    /** README, Effect / scheduling: a dispose made while running waits for
     *  the run to end; the node then never runs again. */
    test("a row that removes itself when done: its run finishes, its cleanup runs once, the others go on", () => {
        const done = [signal(false), signal(false), signal(false)];
        const tick = signal(0);
        const log = [];
        root((c) => {
            done.forEach((d, i) => {
                c.effect((c) => {
                    c.val(tick);
                    if (c.val(d)) {
                        c.dispose();
                        log.push("bye" + i);
                    }
                    c.cleanup(() => log.push("clean" + i));
                });
            });
        });
        c.set(done[1], true);
        expect(log).toEqual(["clean1", "bye1", "clean1"]);
        log.length = 0;
        c.set(tick, 1);
        expect(log.sort()).toEqual(["clean0", "clean2"]);
    });

    /** Same, under a list owner that later re-renders: the self-disposed
     *  row is not torn down a second time. */
    test("a self-disposed row under an owner that re-renders: torn down once, not again with the owner", () => {
        const items = signal([1, 2]);
        const kill = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        if (c.val(kill) === it) {
                            c.dispose();
                        }
                        c.cleanup(() => log.push("clean" + it));
                    });
                }
            });
        });
        c.set(kill, 1);
        expect(log.sort()).toEqual(["clean1", "clean1", "clean2"]);
        log.length = 0;
        c.set(items, [3]);
        expect(log).toEqual(["clean2"]);
    });

    /** README, Effect: an effect takes c.cleanup(); disposed from its own
     *  run, it finishes the run and is torn down once. */
    test("an effect row that disposes itself on a click removes its listener once", () => {
        const src = source();
        const clicks = signal(0);
        let a;
        root((c) => {
            a = c.effect((c) => {
                if (c.val(clicks) > 0) {
                    c.dispose();
                    return;
                }
                const fn = () => c.set(clicks, clicks.get() + 1);
                src.add(fn);
                c.cleanup(() => src.remove(fn));
            });
        });
        expect(src.count()).toBe(1);
        src.emit();
        expect(src.count()).toBe(0);
        expect(a.is(DISPOSED)).toBe(true);
    });
});

describe("the scheduling rule: disposals made while running", () => {
    /** Scheduling rule: a queued sibling disposed in the same pass runs
     *  once, then is disposed. Here it lives in another root. */
    test("an effect that unmounts another root whose effect is queued for the same write: it runs once more, then goes", () => {
        const s = signal(0);
        const log = [];
        let other;
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    other.dispose();
                    log.push("disposed");
                }
            });
        });
        other = root((c) => {
            c.effect((c) => {
                log.push("other" + c.val(s));
                c.cleanup(() => log.push("clean" + c.is(DISPOSED)));
            });
        });
        log.length = 0;
        c.set(s, 1);
        expect(log).toEqual(["disposed", "clean" + false, "other1", "clean" + true]);
        expect(other.is(DISPOSED)).toBe(true);
        c.set(s, 2);
        expect(log.length).toBe(4);
    });

    /** Scheduling rule: a write made while running lands after the run; the
     *  root disposed in the same run is gone before the write reaches it. */
    test("an effect that writes a signal and unmounts the root reading it, in one run: the root never sees the write", () => {
        const s = signal(0);
        const t = signal(0);
        const log = [];
        let other;
        other = root((c) => {
            c.effect((c) => {
                log.push("t" + c.val(t));
            });
        });
        root((c) => {
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.set(t, 1);
                    other.dispose();
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["t0"]);
    });

    /** Scheduling rule, inside batch(): README, Batching: writes are
     *  coalesced; a disposal in the batch lands when it ends. */
    test("unmounting a root inside a batch that also writes what it reads: no run, cleanups once", () => {
        const s = signal(0);
        const log = [];
        const app = root((c) => {
            c.effect((c) => {
                log.push("run" + c.val(s));
                c.cleanup(() => log.push("clean"));
            });
        });
        batch(() => {
            c.set(s, 1);
            app.dispose();
            c.set(s, 2);
        });
        expect(log).toEqual(["run0", "clean"]);
    });

    /** Scheduling rule: dispose() called in a run is not applied until the
     *  run ends, so is(DISPOSED) stays false until then. */
    test("is(DISPOSED) of a node disposed from a run is false until the run ends, true after", () => {
        const s = signal(0);
        let target, during, after;
        root((c) => {
            target = c.effect((c) => {
                c.val(s);
            });
            c.effect((c) => {
                if (c.val(s) === 1) {
                    target.dispose();
                    during = target.is(DISPOSED);
                }
            });
        });
        c.set(s, 1);
        after = target.is(DISPOSED);
        expect(during).toBe(false);
        expect(after).toBe(true);
    });

    /** Scheduling rule: dispose of a list row made from a sibling row's
     *  cleanup during the list's re-run. Each row torn down once. */
    test("a row's cleanup that disposes a later row during the list's re-render: every row cleaned once", () => {
        const items = signal([1, 2, 3]);
        const log = [];
        root((c) => {
            c.effect((c) => {
                const rows = [];
                for (const it of c.val(items)) {
                    rows.push(c.effect((c) => {
                        c.cleanup(() => {
                            log.push("clean" + it);
                            if (it === 3) {
                                rows[0].dispose();
                            }
                        });
                    }));
                }
            });
        });
        c.set(items, [4]);
        expect(log).toEqual(["clean3", "clean2", "clean1"]);
        log.length = 0;
        c.set(items, []);
        expect(log).toEqual(["clean4"]);
    });

    /** Scheduling rule: a refresh made while running is queued; a disposal
     *  of the same node in the same run wins. */
    test("an item refreshed and disposed from one run: it does not run again", () => {
        const s = signal(0);
        let runs = 0;
        let item;
        root((c) => {
            item = c.effect(() => {
                runs++;
            });
            c.effect((c) => {
                if (c.val(s) === 1) {
                    item.refresh();
                    item.dispose();
                }
            });
        });
        c.set(s, 1);
        expect(runs).toBe(1);
        expect(item.is(DISPOSED)).toBe(true);
    });
});

describe("async items and unmounting", () => {
    /** README, Abort controller: aborted when the node is disposed, before
     *  its cleanups. README, c.finalize(): an interrupted run's finalizers
     *  run right after the abort. Stale activation safety: a disposed node
     *  never resumes. */
    test("unmounting a root while a spawn awaits: abort, finalizer, cleanup, and the continuation never runs", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.spawn(async (c) => {
                const ctrl = c.controller();
                ctrl.signal.addEventListener("abort", () => log.push("abort"));
                c.finalize(() => log.push("finalize"));
                c.cleanup(() => log.push("cleanup"));
                await c.suspend(d.promise);
                log.push("continued");
            });
        });
        app.dispose();
        expect(log).toEqual(["abort", "finalize", "cleanup"]);
        d.resolve(1);
        await settle();
        expect(log).toEqual(["abort", "finalize", "cleanup"]);
    });

    /** Stale activation safety: a rejection after disposal is discarded:
     *  "You are never notified about errors from stale activations." */
    test("a fetch that fails after its row was unmounted reaches no handler and throws nowhere", async () => {
        const d = deferred();
        const errs = [];
        const app = root((c) => {
            c.recover((e) => errs.push(e));
            c.spawn(async (c) => {
                c.recover((e) => errs.push(e));
                await c.suspend(d.promise);
            });
        });
        app.dispose();
        d.reject(new Error("network"));
        await settle();
        expect(errs).toEqual([]);
    });

    /** README, Spawn: when a spawn re-runs, the previous run's work is
     *  dropped; a list of item spawns re-rendered while each awaits. */
    test("item spawns re-rendered while in flight: each old item aborted once, only the new items finish", async () => {
        const items = signal([1, 2]);
        const gates = new Map();
        const log = [];
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.spawn(async (c) => {
                        c.controller().signal.addEventListener("abort", () => log.push("abort" + it));
                        const d = deferred();
                        gates.set(it, d);
                        await c.suspend(d.promise);
                        log.push("done" + it);
                    });
                }
            });
        });
        c.set(items, [3]);
        expect(log).toEqual(["abort2", "abort1"]);
        gates.get(1).resolve();
        gates.get(2).resolve();
        gates.get(3).resolve();
        await settle();
        expect(log).toEqual(["abort2", "abort1", "done3"]);
    });

    /** README, c.cleanup() with c.controller(): a cleanup always sees the
     *  controller aborted, on unmount too. */
    test("a spawn's cleanup on unmount sees its controller aborted", async () => {
        let seen;
        const app = root((c) => {
            c.spawn(async (c) => {
                c.cleanup(() => {
                    seen = c.controller().signal.aborted;
                });
                await c.suspend(new Promise(() => {}));
            });
        });
        app.dispose();
        expect(seen).toBe(true);
    });

    /** README, Spawn + Effect: a child created after an await belongs to
     *  the spawn's run, and goes with the root's disposal. */
    test("children a spawn made after its await go with the root, children before the spawn's cleanup", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.spawn(async (c) => {
                c.cleanup(() => log.push("spawn"));
                await c.suspend(d.promise);
                c.effect((c) => {
                    c.cleanup(() => log.push("child"));
                });
            });
        });
        d.resolve();
        await settle();
        app.dispose();
        expect(log).toEqual(["child", "spawn"]);
    });
});

describe("shields around a save that must finish", () => {
    /** README, c.shield(): "Disposal waits"; then the subtree is torn
     *  down, children first, so a cleanup on the root is the "shutdown
     *  finished" hook. */
    test("unmounting during a shielded save: the save finishes, then the cleanups run, root last", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.cleanup(() => log.push("spawn"));
                c.shield();
                await c.suspend(d.promise);
                log.push("saved");
            });
        });
        app.dispose();
        expect(log).toEqual([]);
        d.resolve();
        await settle();
        expect(log).toEqual(["saved", "spawn", "root"]);
        expect(app.is(DISPOSED)).toBe(true);
    });

    /** README, c.shield(): dispose(true) ends every shield, aborts their
     *  controllers, runs the cleanups, and drops each shielded
     *  continuation at its next c.suspend(). */
    test("dispose(true) during a shielded save: aborted and cleaned at once, the continuation is dropped", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.controller().signal.addEventListener("abort", () => log.push("abort"));
                c.finalize(() => log.push("finalize"));
                c.cleanup(() => log.push("spawn"));
                c.shield();
                await c.suspend(d.promise);
                log.push("saved");
            });
        });
        app.dispose(true);
        expect(log).toEqual(["abort", "finalize", "spawn", "root"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["abort", "finalize", "spawn", "root"]);
    });

    /** README, c.shield(): "Owners wait", "Everything else keeps updating
     *  as usual, siblings included." A list whose one row saves. */
    test("a list re-render waits for a row's save; the other rows keep updating meanwhile", async () => {
        const items = signal([1, 2]);
        const label = signal("x");
        const d = deferred();
        const log = [];
        root((c) => {
            c.effect((c) => {
                const list = c.val(items);
                log.push("render" + list.length);
                for (const it of list) {
                    if (it === 1) {
                        c.spawn(async (c) => {
                            c.shield();
                            await c.suspend(d.promise);
                            log.push("saved");
                        });
                    } else {
                        c.effect((c) => {
                            log.push("row" + it + c.val(label));
                        });
                    }
                }
            });
        });
        c.set(items, [2]);
        c.set(label, "y");
        expect(log).toEqual(["render2", "row2x", "row2y"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["render2", "row2x", "row2y", "saved", "render1", "row2y"]);
    });

    /** README, c.shield(): after the shield ends, a dependency change made
     *  meanwhile re-runs the spawn once, with fresh values. */
    test("a shielded autosave whose input changes twice mid-save saves once more, with the latest value", async () => {
        const text = signal("a");
        const gates = [];
        const saved = [];
        root((c) => {
            c.spawn(async (c) => {
                const v = c.val(text);
                c.shield();
                const d = deferred();
                gates.push(d);
                await c.suspend(d.promise);
                saved.push(v);
            });
        });
        c.set(text, "b");
        c.set(text, "c");
        expect(gates.length).toBe(1);
        gates[0].resolve();
        await settle();
        expect(gates.length).toBe(2);
        gates[1].resolve();
        await settle();
        expect(saved).toEqual(["a", "c"]);
    });

    /** README, c.shield(): the shield ends when the run fails at its await;
     *  README, recover: a handled failure keeps the node alive. The owner
     *  is not left locked. */
    test("a shielded save that fails and is handled by the root: the root can then be unmounted at once", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.recover((e) => log.push("failed " + e.error));
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.shield();
                await c.suspend(d.promise);
            });
        });
        d.reject("x");
        await settle();
        expect(log).toEqual(["failed x"]);
        app.dispose();
        expect(log).toEqual(["failed x", "root"]);
    });

    /** README, c.shield(): "Disposal waits" for every shield under the
     *  node; one save per row, unmount waits for both. */
    test("two rows saving: unmount waits for both saves, then every cleanup runs once", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            [d1, d2].forEach((d, i) => {
                c.spawn(async (c) => {
                    c.cleanup(() => log.push("row" + i));
                    c.shield();
                    await c.suspend(d.promise);
                    log.push("saved" + i);
                });
            });
        });
        app.dispose();
        d2.resolve();
        await settle();
        expect(log).toEqual(["saved1"]);
        d1.resolve();
        await settle();
        expect(log).toEqual(["saved1", "saved0", "row1", "row0", "root"]);
    });
});

describe("c.fatal() from ordinary runs", () => {
    /** README, Fatal errors: the tree is torn down in full, so listeners
     *  are released; the write gets the FATAL; other trees are left alone. */
    test("a row effect that calls c.fatal() on a write: every listener of its tree is removed, another tree keeps its own", () => {
        const s = signal(0);
        const src = source();
        const listen = (c) => {
            const fn = () => {};
            src.add(fn);
            c.cleanup(() => src.remove(fn));
        };
        let other;
        const app = root((c) => {
            listen(c);
            c.effect((c) => {
                listen(c);
                for (let i = 0; i < 3; i++) {
                    c.effect((c) => {
                        listen(c);
                        if (c.val(s) === 1 && i === 1) {
                            c.fatal("broken");
                        }
                    });
                }
            });
        });
        other = root((c) => {
            listen(c);
            c.effect((c) => {
                c.val(s);
                listen(c);
            });
        });
        expect(src.count()).toBe(7);
        const err = catchOf(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("broken");
        expect(app.is(DISPOSED)).toBe(true);
        expect(other.is(DISPOSED)).toBe(false);
        expect(src.count()).toBe(2);
    });

    /** README, Fatal errors: "nothing in it runs again"; the engine stays
     *  usable for the trees left. */
    test("after a tree's c.fatal(), writes run nothing in it and the next write to another tree works", () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                const v = c.val(s);
                log.push("a" + v);
                if (v === 1) {
                    c.fatal("x");
                }
            });
        });
        root((c) => {
            c.effect((c) => {
                log.push("b" + c.val(s));
            });
        });
        expect(isFatal(catchOf(() => c.set(s, 1)))).toBe(true);
        log.length = 0;
        c.set(s, 2);
        expect(log).toEqual(["b2"]);
    });

    /** README, Fatal errors: "Its tree is torn down, once the code running
     *  in it has unwound: the outermost root() above it". A root made in a
     *  root fn is its own tree: its root() throws the FATAL to the outer fn. */
    test("a nested root's c.fatal() inside an outer root fn: the inner root() throws it, the outer root lives", () => {
        const log = [];
        let err, inner;
        const outer = root((c) => {
            c.cleanup(() => log.push("outer"));
            err = catchOf(() => {
                inner = root((r) => {
                    r.cleanup(() => log.push("inner"));
                    r.fatal("F");
                });
            });
            log.push("outer goes on");
        });
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("F");
        /** Changed 2026-11-23 (snapshot): the inner tree is torn down when the outer fn returns. */
        expect(log).toEqual(["outer goes on", "inner"]);
        expect(outer.is(DISPOSED)).toBe(false);
        outer.dispose();
        expect(log).toEqual(["outer goes on", "inner", "outer"]);
    });

    /** README, Fatal errors: a fatal from an effect's first run waits for
     *  the root fn; a catch around the creation changes nothing. */
    test("a root fn that catches the c.fatal() of a child's first run: root() still throws, every cleanup ran once", () => {
        const log = [];
        let caught = false;
        const err = catchOf(() =>
            root((c) => {
                c.cleanup(() => log.push("root"));
                c.effect((c) => c.cleanup(() => log.push("first")));
                try {
                    c.effect((c) => {
                        c.cleanup(() => log.push("bad"));
                        c.fatal("F");
                    });
                } catch (e) {
                    caught = true;
                }
                log.push("fn end");
            })
        );
        expect(caught).toBe(true);
        expect(isFatal(err)).toBe(true);
        expect(log).toEqual(["fn end", "bad", "first", "root"]);
    });

    /** README, Fatal errors: the tree is torn down with dispose(true)
     *  semantics: "shields under it are ended rather than waited for". */
    test("c.fatal() from an event handler while a row's save is shielded: the tree goes now, the save's continuation is dropped", async () => {
        const d = deferred();
        const log = [];
        let kept;
        const app = root((c) => {
            kept = c;
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.cleanup(() => log.push("row"));
                c.shield();
                await c.suspend(d.promise);
                log.push("saved");
            });
        });
        const err = catchOf(() => kept.fatal("logout"));
        expect(isFatal(err)).toBe(true);
        expect(log).toEqual(["row", "root"]);
        expect(app.is(DISPOSED)).toBe(true);
        d.resolve();
        await settle();
        expect(log).toEqual(["row", "root"]);
    });

    /** README, Fatal errors: the effect made directly on the global c is
     *  the top of its tree; it is torn down, its children first. The child
     *  re-ran first, so its old run's cleanup ran then. */
    test("c.fatal() in a child of an effect on the global c: that effect's tree goes, children first", () => {
        const s = signal(0);
        const log = [];
        const top = c.effect((c) => {
            c.cleanup(() => log.push("top"));
            c.effect((c) => {
                c.cleanup(() => log.push("child"));
                if (c.val(s) === 1) {
                    c.fatal("F");
                }
            });
        });
        const err = catchOf(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(log).toEqual(["child", "child", "top"]);
        expect(top.is(DISPOSED)).toBe(true);
    });
});

describe("teardown errors reach the caller in order", () => {
    /** README, c.cleanup(): every cleanup runs; README, What the caller
     *  gets: one Defect, the first error main, the others in inner in order.
     *  Children (last first) before the root's own cleanups. */
    test("unmounting a root whose two rows and own cleanup throw: dispose() throws one Defect, in teardown order", () => {
        const app = root((c) => {
            c.cleanup(() => {
                throw "root";
            });
            c.effect((c) => c.cleanup(() => {
                throw "row1";
            }));
            c.effect((c) => c.cleanup(() => {
                throw "row2";
            }));
        });
        const err = catchOf(() => app.dispose());
        expect(err.type).toBe(PANIC);
        expect(errorsOf(err)).toEqual(["row2", "row1", "root"]);
    });

    /** UNSURE: two roots unmounted in one batch, each with two failing cleanups, throw [a1, b1, a2, b2]: the first error of each teardown goes to ERRORS, the rest to SUPPRESSED, and throwCollected() (src/internal.js:4740) puts all of ERRORS before all of SUPPRESSED. docs/1.0-api.md section 4 says the second list goes "behind the first list"; README, What the caller gets says inner holds the others "in order", and this round's rule is "teardown errors reach the caller in the order they happened". Which order is intended across teardowns, or across nodes re-run in one flush? */
    test("two roots unmounted in one batch, each with two failing cleanups: the batch throws all four, in the order they happened", () => {
        const a = root((c) => {
            c.cleanup(() => {
                throw "a2";
            });
            c.cleanup(() => {
                throw "a1";
            });
        });
        const b = root((c) => {
            c.cleanup(() => {
                throw "b2";
            });
            c.cleanup(() => {
                throw "b1";
            });
        });
        const err = catchOf(() =>
            batch(() => {
                a.dispose();
                b.dispose();
            })
        );
        expect(errorsOf(err)).toEqual(["a1", "a2", "b1", "b2"]);
    });

    /** README, Root: "If fn throws, the caller never gets the root back, so
     *  it is disposed"; README, What the caller gets: the setup error first,
     *  then the teardown's. */
    test("a root fn that throws after making a row whose cleanup throws: root() throws the fn's error first, the cleanup's after", () => {
        const log = [];
        const err = catchOf(() =>
            root((c) => {
                c.effect((c) => c.cleanup(() => {
                    log.push("row");
                    throw "cleanup";
                }));
                throw "setup";
            })
        );
        expect(log).toEqual(["row"]);
        expect(errorsOf(err)).toEqual(["setup", "cleanup"]);
    });

    /** README, c.cleanup(): "On dispose, it goes to the node's own handlers,
     *  then to the owners above it." The root's handler takes the first;
     *  the caller gets the rest. */
    test("a root with a handler unmounted while two rows' cleanups throw: the handler takes the first, dispose() throws the second", () => {
        const handled = [];
        const app = root((c) => {
            c.recover((e) => handled.push(e.error));
            c.effect((c) => c.cleanup(() => {
                throw "row1";
            }));
            c.effect((c) => c.cleanup(() => {
                throw "row2";
            }));
        });
        const err = catchOf(() => app.dispose());
        expect(handled).toEqual(["row2"]);
        expect(err !== null && errorsOf(err)).toEqual(["row1"]);
    });
});

describeSrc("engine health after ordinary scenarios", () => {
    /** README, Limitations: owner lists are compacted once a child is
     *  disposed on its own; a re-run replaces its children. No subscription
     *  of a replaced child is left behind. */
    test("a list re-rendered 100 times: one subscription per live item, and the owner holds only the live items", () => {
        const items = signal([1, 2, 3]);
        const sel = signal(0);
        let list;
        root((c) => {
            list = c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        c.val(sel);
                        c.cleanup(() => {});
                    });
                    c.on(sel, () => {});
                    c.compute((c) => c.val(sel) + it);
                }
            });
        });
        for (let i = 0; i < 100; i++) {
            c.set(items, i % 2 === 0 ? [1, 2] : [1, 2, 3, 4]);
        }
        expect(subs(sel)).toBe(3 * 4);
        expect(list._owned.length).toBe(3 * 4);
        expect(sel._subs.length).toBeLessThanOrEqual(64);
    });

    /** README, Limitations: "a child disposed on its own stays in its
     *  owner's _owned list until the owner compacts the list, once the
     *  disposal has finished." */
    test("a keyed list of rows owned by the root, added and removed 200 times: the root's list holds only live rows", () => {
        const keys = signal([]);
        const sel = signal(0);
        let app;
        app = root((r) => {
            const rows = new Map();
            r.effect((c) => {
                const next = c.val(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        row.dispose();
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        rows.set(k, r.effect((c) => {
                            c.val(sel);
                        }));
                    }
                }
            });
        });
        for (let i = 0; i < 200; i++) {
            c.set(keys, [i, i + 1, i + 2]);
        }
        expect(subs(sel)).toBe(3);
        expect(app._owned.length).toBe(4);
        app.dispose();
        expect(subs(sel)).toBe(0);
        expect(subs(keys)).toBe(0);
    });

    /** Same, with rows that are actions: README, Action: "The root or effect
     *  that creates it disposes it". */
    test("action rows owned by the root, added and removed 200 times: the root's list holds only live rows", () => {
        const keys = signal([]);
        const sel = signal(0);
        let app;
        app = root((r) => {
            const rows = new Map();
            r.effect((c) => {
                const next = c.val(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        row.dispose();
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        rows.set(k, r.on(sel, () => {}));
                    }
                }
            });
        });
        for (let i = 0; i < 200; i++) {
            c.set(keys, [i, i + 1]);
        }
        expect(subs(sel)).toBe(2);
        expect(app._owned.length).toBe(3);
    });

    /** README, Effect: hiding disposes the inner effect; no subscription is
     *  left on what it read. */
    test("show/hide 100 times leaves no subscription on what the hidden subtree read", () => {
        const show = signal(true);
        const a = signal(0);
        const b = signal(0);
        root((c) => {
            c.effect(show, (on, c) => {
                if (on) {
                    c.effect((c) => {
                        c.val(a);
                        c.effect((c) => c.val(b));
                        c.compute(b, (v) => v);
                    });
                }
            });
        });
        for (let i = 0; i < 100; i++) {
            c.set(show, false);
            c.set(show, true);
        }
        c.set(show, false);
        expect(subs(a)).toBe(0);
        expect(subs(b)).toBe(0);
    });

    /** README, Effect / scheduling: self-disposed rows are purged from their
     *  owner and leave nothing on what they read. */
    test("rows that dispose themselves leave no subscription and are purged from the root", () => {
        const s = signal(0);
        let app;
        app = root((c) => {
            for (let i = 0; i < 10; i++) {
                c.effect((c) => {
                    if (c.val(s) >= i) {
                        c.dispose();
                    }
                });
            }
        });
        for (let i = 1; i <= 10; i++) {
            c.set(s, i);
        }
        expect(subs(s)).toBe(0);
        expect(app._owned.length).toBe(0);
    });

    /** README, Fatal errors: the tree is torn down in full; nothing in it
     *  stays linked to what it read. */
    test("a tree ended by c.fatal() from a row on a write leaves no subscription", () => {
        const s = signal(0);
        const t = signal(0);
        root((c) => {
            c.compute((c) => c.val(t));
            c.effect((c) => {
                c.val(t);
                c.on(t, () => {});
                c.effect((c) => {
                    c.val(t);
                    if (c.val(s) === 1) {
                        c.fatal("x");
                    }
                });
            });
        });
        catchOf(() => c.set(s, 1));
        expect(subs(s)).toBe(0);
        expect(subs(t)).toBe(0);
    });

    /** README, c.shield(): the disposed subtree is unlinked while it waits,
     *  then torn down: nothing is left linked afterwards. */
    test("an unmount held by a row's save: no subscription is left once the save ends", async () => {
        const s = signal(0);
        const d = deferred();
        const app = root((c) => {
            c.effect((c) => c.val(s));
            c.spawn(async (c) => {
                c.val(s);
                c.shield();
                await c.suspend(d.promise);
                c.val(s);
                c.effect((c) => c.val(s));
            });
        });
        app.dispose();
        d.resolve();
        await settle();
        expect(subs(s)).toBe(0);
    });

    /** README, Task: a spawn awaiting a task; unmounting both leaves no
     *  waiter and no subscription. */
    test("unmounting a root while its spawn awaits its task: no subscription or waiter is left", async () => {
        const id = signal(1);
        const d = deferred();
        let t;
        const app = root((c) => {
            t = c.task(id, async (v, c) => await c.suspend(d.promise));
            c.spawn(async (c) => {
                await c.suspend(t);
            });
        });
        app.dispose();
        expect(subs(id)).toBe(0);
        d.resolve(5);
        await settle();
        expect(subs(id)).toBe(0);
    });
});

describe("collection after ordinary mount and unmount", () => {
    /** README, Root: dispose() tears the tree down; nothing anod holds keeps
     *  it alive while the signals it read live on. */
    test("mount and unmount 20 times: every root and child is collected while the signals live", async () => {
        const s = signal(0);
        const src = source();
        const refs = [];
        /** In a plain function: an async fn's frame keeps its last block
         *  binding alive across awaits on V8. */
        const mount = () => {
            const app = root((c) => {
                refs.push(new WeakRef(c.effect((c) => {
                    c.val(s);
                    const fn = () => {};
                    src.add(fn);
                    c.cleanup(() => src.remove(fn));
                    refs.push(new WeakRef(c.compute((c) => c.val(s))));
                })));
                refs.push(new WeakRef(c.on(s, () => {})));
            });
            refs.push(new WeakRef(app));
            app.dispose();
        };
        for (let i = 0; i < 20; i++) {
            mount();
        }
        await expectCollected(refs);
        expect(refs.every((r) => r.deref() === void 0)).toBe(true);
        expect(src.count()).toBe(0);
        c.set(s, 1);
    });

    /** Same, for keyed rows disposed one by one from the list's run. */
    test("keyed rows removed from a live list are collected", async () => {
        const keys = signal([1, 2, 3]);
        const s = signal(0);
        const refs = new Map();
        root((r) => {
            const rows = new Map();
            r.effect((c) => {
                const next = c.val(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        row.dispose();
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        const row = r.effect((c) => c.val(s));
                        rows.set(k, row);
                        refs.set(k, new WeakRef(row));
                    }
                }
            });
        });
        c.set(keys, [3]);
        const gone = [refs.get(1), refs.get(2)];
        await expectCollected(gone);
        expect(gone.every((r) => r.deref() === void 0)).toBe(true);
        c.set(s, 1);
    });

    /** Stale activation safety: a spawn unmounted mid-await is released once
     *  its promise settles (the continuation is dropped). */
    test("a spawn unmounted mid-await is collected once its promise settles", async () => {
        let d = deferred();
        const s = signal(0);
        let ref;
        (() => {
            const app = root((c) => {
                ref = new WeakRef(c.spawn(async (c) => {
                    c.val(s);
                    await c.suspend(d.promise);
                }));
            });
            app.dispose();
        })();
        d.resolve();
        d = null;
        await settle();
        await expectCollected([ref]);
        expect(ref.deref()).toBe(void 0);
    });

    /** README, Fatal errors: a tree a c.fatal() ended is released. */
    test("a tree ended by c.fatal() is collected while its signal lives", async () => {
        const s = signal(0);
        const refs = [];
        (() => {
            const app = root((c) => {
                refs.push(new WeakRef(c.effect((c) => {
                    if (c.val(s) === 1) {
                        c.fatal("x");
                    }
                })));
            });
            refs.push(new WeakRef(app));
        })();
        catchOf(() => c.set(s, 1));
        await expectCollected(refs);
        expect(refs.every((r) => r.deref() === void 0)).toBe(true);
    });
});

describe("component-like scenarios", () => {
    /** README, c.shield(): owners wait for a shield below them, then re-run
     *  once with fresh values; README, Abort controller: the old page's load
     *  is aborted at its teardown. */
    test("a route switched twice while the page's autosave runs: one re-render, to the latest route, after the save", async () => {
        const route = signal("a");
        const save = deferred();
        const log = [];
        root((c) => {
            c.effect((c) => {
                const page = c.val(route);
                log.push("render " + page);
                c.spawn(async (c) => {
                    c.controller().signal.addEventListener("abort", () => log.push("abort load " + page));
                    await c.suspend(new Promise(() => {}));
                });
                if (page === "a") {
                    c.spawn(async (c) => {
                        c.shield();
                        await c.suspend(save.promise);
                        log.push("saved");
                    });
                }
                c.cleanup(() => log.push("leave " + page));
            });
        });
        c.set(route, "b");
        c.set(route, "c");
        expect(log).toEqual(["render a"]);
        save.resolve();
        await settle();
        expect(log).toEqual(["render a", "saved", "abort load a", "leave a", "render c"]);
    });

    /** README, Recovery: "Handled by the node's own handler, the node
     *  survives; by an owner's, it is disposed". An error boundary that
     *  shows a fallback through a signal. */
    test("an error boundary: a failing child is disposed, the boundary re-renders a fallback, and recovers on reset", () => {
        const s = signal(0);
        const failed = signal(false);
        const log = [];
        root((c) => {
            c.effect((c) => {
                c.recover((e) => {
                    log.push("caught " + e.error);
                    c.set(failed, true);
                });
                if (c.val(failed)) {
                    log.push("fallback");
                    c.cleanup(() => log.push("leave fallback"));
                    return;
                }
                c.effect((c) => {
                    c.cleanup(() => log.push("leave ok"));
                });
                c.effect((c) => {
                    c.cleanup(() => log.push("leave bad"));
                    if (c.val(s) === 1) {
                        throw "boom";
                    }
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["leave bad", "caught boom", "leave bad", "leave ok", "fallback"]);
        log.length = 0;
        c.set(s, 0);
        c.set(failed, false);
        expect(log).toEqual(["leave fallback"]);
        log.length = 0;
        c.set(s, 1);
        expect(log).toEqual(["leave bad", "caught boom", "leave bad", "leave ok", "fallback"]);
    });

    /** README, Root: a modal as a child root, closed by its own button (an
     *  idle event handler) and by its owner's cleanup: torn down once. */
    test("a modal root closed from its own handler and again by its owner's cleanup: torn down once", () => {
        const open = signal(true);
        const btn = source();
        const log = [];
        root((c) => {
            c.effect(open, (isOpen, c) => {
                if (!isOpen) {
                    return;
                }
                const modal = root((m) => {
                    m.effect((c) => {
                        const close = () => {
                            modal.dispose();
                            c.set(open, false);
                        };
                        btn.add(close);
                        c.cleanup(() => {
                            btn.remove(close);
                            log.push("modal gone");
                        });
                    });
                });
                c.cleanup(() => modal.dispose());
            });
        });
        btn.emit();
        expect(log).toEqual(["modal gone"]);
        expect(btn.count()).toBe(0);
        c.set(open, true);
        expect(btn.count()).toBe(1);
    });

    /** README, Effect: an effect takes c.cleanup(), which runs before its
     *  next run and when it is disposed. Listener bindings as effects under
     *  a component that re-renders. */
    test("effect bindings with listeners under a re-rendering component: one listener per live binding", () => {
        const items = signal([1, 2, 3]);
        const hover = signal(0);
        const src = source();
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        c.val(hover);
                        const fn = () => {};
                        src.add(fn);
                        c.cleanup(() => src.remove(fn));
                    });
                }
            });
        });
        expect(src.count()).toBe(3);
        c.set(hover, 1);
        expect(src.count()).toBe(3);
        c.set(items, [1]);
        expect(src.count()).toBe(1);
        batch(() => {
            c.set(hover, 2);
            c.set(items, [1, 2]);
        });
        expect(src.count()).toBe(2);
    });

    /** README, Abort controller: "aborted when the node re-runs or is
     *  disposed, before its cleanups run"; teardown order per node: abort,
     *  finalizers, children, cleanups. A parent spawn and a child spawn,
     *  both in flight. */
    test("unmounting a parent spawn and its child spawn in flight: parent abort, parent finalizer, child teardown, parent cleanup", async () => {
        const log = [];
        const never = new Promise(() => {});
        const app = root((c) => {
            c.spawn(async (c) => {
                c.controller().signal.addEventListener("abort", () => log.push("P abort"));
                c.finalize(() => log.push("P finalize"));
                c.cleanup(() => log.push("P cleanup"));
                c.spawn(async (c) => {
                    c.controller().signal.addEventListener("abort", () => log.push("C abort"));
                    c.finalize(() => log.push("C finalize"));
                    c.cleanup(() => log.push("C cleanup"));
                    await c.suspend(never);
                });
                await c.suspend(never);
            });
        });
        app.dispose();
        expect(log).toEqual(["P abort", "P finalize", "C abort", "C finalize", "C cleanup", "P cleanup"]);
    });

    /** README, Root: "A root created inside a running node stays in its
     *  transaction"; README, What the caller gets: "a root() inside a run
     *  is not where errors leave anod: what its fn throws passes to the code
     *  around it as it is". The root is still disposed. */
    test("a row root made in a list run whose fn throws: the list run gets the raw error, and the row is disposed", () => {
        const items = signal([1]);
        const log = [];
        let caught, row;
        root((c) => {
            c.effect((c) => {
                if (c.val(items).length === 2) {
                    try {
                        root((r) => {
                            row = r;
                            r.cleanup(() => log.push("row cleanup"));
                            throw "bad row";
                        });
                    } catch (e) {
                        caught = e;
                    }
                }
            });
        });
        c.set(items, [1, 2]);
        expect(caught).toBe("bad row");
        expect(log).toEqual(["row cleanup"]);
        expect(row.is(DISPOSED)).toBe(true);
    });

    /** README, Batching / What the caller gets: inside a batch, a root()
     *  fn's error passes to the batch fn as it is; the root is disposed when
     *  the batch ends. */
    test("a root made in a batch whose fn throws, caught in the batch: the raw error, and the root is disposed after", () => {
        const log = [];
        let caught, r;
        batch(() => {
            try {
                root((c) => {
                    r = c;
                    c.cleanup(() => log.push("cleanup"));
                    throw "bad";
                });
            } catch (e) {
                caught = e;
            }
            log.push("batch goes on");
        });
        expect(caught).toBe("bad");
        expect(log).toEqual(["batch goes on", "cleanup"]);
        expect(r.is(DISPOSED)).toBe(true);
    });

    /** README, Task / Stale activation safety: a spawn in a sibling
     *  component awaits a row's task; the row is removed, so the waiter is
     *  rejected with a PANIC its handler takes. */
    test("a summary spawn awaiting a row's task when the row is removed: its handler gets the PANIC, it then re-runs fine", async () => {
        const rows = signal([1]);
        const d = deferred();
        const log = [];
        let task;
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(rows)) {
                    task = c.task(async (c) => await c.suspend(d.promise));
                }
            });
            c.spawn(async (c) => {
                c.recover((e) => log.push(e.type === PANIC ? "panic" : "other"));
                const t = task;
                await c.suspend(t);
                log.push("got");
            });
        });
        c.set(rows, []);
        await settle();
        expect(log).toEqual(["panic"]);
    });
});

describe("shields are never left locked", () => {
    /** README, c.shield(): "it holds from then on, until the activation
     *  ends: when the function returns or throws, when its promise settles".
     *  A shield taken after an await holds the rest of the run, then ends. */
    test("a shield taken after the first await: the unmount waits for the rest of the run only", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                await c.suspend(d1.promise);
                c.shield();
                await c.suspend(d2.promise);
                log.push("done");
            });
        });
        d1.resolve();
        await settle();
        app.dispose();
        expect(log).toEqual([]);
        d2.resolve();
        await settle();
        expect(log).toEqual(["done", "root"]);
    });

    /** README, c.shield(): the activation ends when its promise settles; an
     *  async fn with no await settles on the next microtask. */
    test("a shielded spawn with no await: the root can be unmounted once its promise settled", async () => {
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.shield();
                log.push("ran");
            });
        });
        await settle();
        app.dispose();
        expect(log).toEqual(["ran", "root"]);
    });

    /** README, c.shield(): the shield ends "when a callback suspend
     *  delivers". Delivered synchronously from its setup. */
    test("a shielded callback suspend whose source resolves at once: nothing stays locked", () => {
        const s = signal(0);
        const log = [];
        let owner;
        const app = root((c) => {
            owner = c.effect((c) => {
                log.push("owner" + c.val(s));
                c.spawn((c) => {
                    c.shield();
                    c.suspend((resolve) => resolve(1));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["owner0", "owner1"]);
        app.dispose();
        expect(owner.is(DISPOSED)).toBe(true);
    });

    /** README, c.shield(): the shield ends when its run throws. A callback
     *  source that throws synchronously fails the run. */
    test("a shielded callback suspend whose source throws: the failure is handled and nothing stays locked", () => {
        const s = signal(0);
        const log = [];
        const app = root((c) => {
            c.recover((e) => log.push("caught " + said(e)));
            c.effect((c) => {
                log.push("owner" + c.val(s));
                c.spawn((c) => {
                    c.shield();
                    c.suspend(() => {
                        throw "src";
                    });
                });
            });
        });
        c.set(s, 1);
        app.dispose();
        expect(log).toEqual(["owner0", "caught src", "owner1", "caught src"]);
        expect(app.is(DISPOSED)).toBe(true);
    });

    /** README, c.finalize() + c.shield(): a finalizer that throws fails the
     *  run, as a cleanup does; the shield ends with the run. */
    test("a shielded spawn whose finalizer throws at the end of its run: the root's handler gets it, the unmount is not held", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.recover((e) => log.push("caught " + said(e)));
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.shield();
                c.finalize(() => {
                    throw "fin";
                });
                await c.suspend(d.promise);
            });
        });
        d.resolve();
        await settle();
        app.dispose();
        expect(log).toEqual(["caught fin", "root"]);
    });

    /** README, c.shield() + recover: a handler that rethrows passes the
     *  error up; the root's handler takes it; the spawn is disposed and its
     *  shield ended, so its owner re-runs. */
    test("a shielded row whose own handler rethrows on failure: its owner is released and re-runs once", async () => {
        const s = signal(0);
        const d = deferred();
        const log = [];
        root((c) => {
            c.recover((e) => log.push("root caught " + said(e)));
            c.effect((c) => {
                log.push("owner" + c.val(s));
                if (c.val(s) === 0) {
                    c.spawn(async (c) => {
                        c.recover((e) => {
                            throw e;
                        });
                        c.shield();
                        await c.suspend(d.promise);
                    });
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["owner0"]);
        d.reject("save failed");
        await settle();
        expect(log).toEqual(["owner0", "root caught save failed", "owner1"]);
    });

    /** README, c.shield(): a shielded node awaiting a task that is disposed
     *  is told (PANIC), so its run fails and its shield ends. */
    test("a shielded save awaiting a task of another root that is unmounted: told, the shield ends, the unmount proceeds", async () => {
        const d = deferred();
        const log = [];
        let t;
        const other = root((c) => {
            t = c.task(async (c) => await c.suspend(d.promise));
        });
        const app = root((c) => {
            c.recover((e) => log.push("caught " + e.type));
            c.cleanup(() => log.push("root"));
            c.spawn(async (c) => {
                c.shield();
                await c.suspend(t);
                log.push("never");
            });
        });
        app.dispose();
        other.dispose();
        await settle();
        expect(log).toEqual(["caught " + PANIC, "root"]);
    });

    /** README, c.shield(): "Only effects and spawns can shield"; shield()
     *  from a sync effect's run ends with the run. A row that shields on
     *  every re-run never holds its owner between runs. */
    test("a sync row that shields on every run: its owner re-renders and unmounts normally", () => {
        const s = signal(0);
        const items = signal([1]);
        const log = [];
        const app = root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        c.shield();
                        log.push("row" + it + ":" + c.val(s));
                    });
                }
            });
        });
        c.set(s, 1);
        c.set(items, [2]);
        app.dispose();
        expect(log).toEqual(["row1:0", "row1:1", "row2:1"]);
        expect(app.is(DISPOSED)).toBe(true);
    });

    /** README, c.shield(): dispose(true) "also works on a disposal that is
     *  already waiting"; after it, everything is released, and a new root
     *  in the same tick works. */
    test("a waiting unmount forced with dispose(true): torn down once, and the engine takes a new root at once", async () => {
        const d = deferred();
        const s = signal(0);
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("old"));
            c.spawn(async (c) => {
                c.shield();
                await c.suspend(d.promise);
            });
        });
        app.dispose();
        app.dispose(true);
        root((c) => {
            c.effect((c) => log.push("new" + c.val(s)));
        });
        c.set(s, 1);
        expect(log).toEqual(["old", "new0", "new1"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["old", "new0", "new1"]);
    });

    /** README, c.shield(): an owner whose re-run waits on a shield re-runs
     *  once it ends; a second shield taken by the new run holds the next
     *  unmount again. */
    test("a page that re-renders after its save and saves again: the unmount waits for the second save", async () => {
        const s = signal(0);
        const gates = [];
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            c.effect((c) => {
                const v = c.val(s);
                c.spawn(async (c) => {
                    c.shield();
                    const d = deferred();
                    gates.push(d);
                    await c.suspend(d.promise);
                    log.push("saved" + v);
                });
            });
        });
        c.set(s, 1);
        gates[0].resolve();
        await settle();
        expect(gates.length).toBe(2);
        app.dispose();
        expect(log).toEqual(["saved0"]);
        gates[1].resolve();
        await settle();
        expect(log).toEqual(["saved0", "saved1", "root"]);
    });
});

describe("is(DISPOSED) at each stage", () => {
    /** README, is(): DISPOSED is a state; README, c.cleanup(): a re-run is not
     *  a disposal. A child torn down by its owner's re-run is disposed. */
    test("on an owner's re-run: the owner's cleanup reads false, the replaced child's cleanup reads true", () => {
        const s = signal(0);
        const log = [];
        root((c) => {
            c.effect((c) => {
                c.val(s);
                c.cleanup(() => log.push("owner " + c.is(DISPOSED)));
                c.effect((c) => {
                    c.cleanup(() => log.push("child " + c.is(DISPOSED)));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["child true", "owner false"]);
    });

    /** README, is(): on unmount, every node reads DISPOSED in its cleanup,
     *  and a child's cleanup sees its owner disposed already. */
    test("on unmount: a child's cleanup reads both itself and its root as disposed", () => {
        const log = [];
        let app;
        app = root((c) => {
            c.effect((c) => {
                c.cleanup(() => log.push(c.is(DISPOSED) + " " + app.is(DISPOSED)));
            });
        });
        app.dispose();
        expect(log).toEqual(["true true"]);
    });

    /** README, c.shield(): "Disposal waits"; until then the root is not
     *  disposed, and its cleanup reads DISPOSED once it runs. */
    test("a root whose unmount waits on a save: not DISPOSED while it waits, DISPOSED in its cleanup and after", async () => {
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("cleanup " + c.is(DISPOSED)));
            c.spawn(async (c) => {
                c.shield();
                await c.suspend(d.promise);
            });
        });
        app.dispose();
        log.push("waiting " + app.is(DISPOSED));
        d.resolve();
        await settle();
        log.push("after " + app.is(DISPOSED));
        expect(log).toEqual(["waiting false", "cleanup true", "after true"]);
    });

    /** README, is(): every node kind reads DISPOSED once disposed with dispose(true). */
    test("dispose(true) of each kind outside any shield: each reads DISPOSED and its cleanup ran once", () => {
        const log = [];
        const s = signal(0);
        let nodes;
        root((c) => {
            nodes = [
                c.compute((c) => c.cleanup(() => log.push("compute"))),
                c.task(async (c) => c.cleanup(() => log.push("task"))),
                c.effect((c) => c.cleanup(() => log.push("effect"))),
                c.spawn(async (c) => c.cleanup(() => log.push("spawn"))),
                /** An action has no cleanups. */
                c.on(s, () => {})
            ];
        });
        nodes.forEach((n) => n.dispose(true));
        nodes.forEach((n) => n.dispose(true));
        expect(nodes.map((n) => n.is(DISPOSED))).toEqual([true, true, true, true, true]);
        expect(log).toEqual(["compute", "task", "effect", "spawn"]);
    });
});

describe("c.fatal() and disposals that wait on a shield", () => {
    /** FIXED 2026-11-22, was EDGE: a row whose unmount waits on its save, disposed in the same flush pass as its tree's c.fatal(), is never torn down: no abort, finalizer or cleanup. Root cause: src/internal.js:4861 killTree() ends the shields at once (endShields -> countOff, src/internal.js:6873 marks the held row DISPOSED "for replay() to tear down"), but the teardown is left to the flush's next pass; in between, the PURGES phase (src/internal.js:7519, queued by the row's own dispose at 7428) runs _purge (src/internal.js:1723), which drops the row from the root's _owned as already disposed, so the root's teardown never reaches it. README, Fatal errors: "As with dispose(true), shields under it are ended rather than waited for, and the teardown runs in full, so listeners, timers, sockets and pending work are released." */
    test("a saving row disposed in the same batch as its tree's c.fatal(): the row is still torn down in full", () => {
        const s = signal(0);
        const log = [];
        let row;
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            row = c.spawn(async (c) => {
                c.controller().signal.addEventListener("abort", () => log.push("abort"));
                c.finalize(() => log.push("finalize"));
                c.cleanup(() => log.push("row"));
                c.shield();
                await c.suspend(new Promise(() => {}));
            });
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.fatal("F");
                }
            });
        });
        const err = catchOf(() =>
            batch(() => {
                row.dispose();
                c.set(s, 1);
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(app.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["abort", "finalize", "row", "root"]);
    });

    /** Control: the same with dispose(true) of the root instead of c.fatal(). */
    test("control: a saving row disposed in the same batch as dispose(true) of its root: torn down in full", () => {
        const log = [];
        let row;
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            row = c.spawn(async (c) => {
                c.cleanup(() => log.push("row"));
                c.shield();
                await c.suspend(new Promise(() => {}));
            });
        });
        batch(() => {
            row.dispose();
            app.dispose(true);
        });
        expect(log).toEqual(["row", "root"]);
    });

    /** FIXED 2026-11-22, was EDGE: c.fatal() in a spawn's synchronous first step does not stop its creator's run (an async fn turns the throw into a rejection), and a shield a later sibling takes in that run holds the FATAL teardown until its save ends: the write throws the FATAL while the tree is alive, and the save's continuation runs. Root cause: src/internal.js:4861 killTree() ends the shields when c.fatal() is called, but the teardown waits for the flush's DISPOSES pass; EffectProto.shield (src/internal.js:2493) still locks a node of the ended tree (lockPath via isOwner, since nothing in it is marked DISPOSED), so RootProto._dispose defers (deferDispose). dispose(true) made in a run ends the shields at drain time (forceLater), after the run, so it has no such window. README, Fatal errors: "It ends the tree at once ... As with dispose(true), shields under it are ended rather than waited for"; "nothing in it runs again". */
    test("c.fatal() in a spawn's first step, then a saving sibling in the same run: the tree is torn down at once, the save never resumes", async () => {
        const s = signal(0);
        const d = deferred();
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            c.effect((c) => {
                if (c.val(s) === 1) {
                    c.spawn(async (c) => {
                        c.fatal("no session");
                    });
                    c.spawn(async (c) => {
                        c.cleanup(() => log.push("saver"));
                        c.shield();
                        await c.suspend(d.promise);
                        log.push("saved");
                    });
                }
            });
        });
        const err = catchOf(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(app.is(DISPOSED)).toBe(true);
        expect(log).toEqual(["saver", "root"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["saver", "root"]);
    });
});

describe("a failing run's own teardown", () => {
    /** README, c.cleanup(): "It never replaces an error: if the node is
     *  failing already, the first error is the one handled, and no handler
     *  is asked about the cleanup's, which the caller gets after it." A row
     *  that fails after making a child whose cleanup throws. */
    test("a row that fails after making a child whose cleanup throws: the root's handler sees only the run's error, the write throws the cleanup's", () => {
        const s = signal(0);
        const handled = [];
        let row;
        root((c) => {
            c.recover((e) => handled.push(e.error));
            row = c.effect((c) => {
                c.recover((e) => {
                    handled.push("row saw " + e.error);
                    throw e;
                });
                if (c.val(s) === 1) {
                    c.effect((c) => c.cleanup(() => {
                        throw "cleanup";
                    }));
                    throw "run";
                }
            });
        });
        const err = catchOf(() => c.set(s, 1));
        expect(handled).toEqual(["row saw run", "run"]);
        expect(row.is(DISPOSED)).toBe(true);
        expect(err !== null && errorsOf(err)).toEqual(["cleanup"]);
    });

    /** An effect whose run throws after registering a cleanup that throws
     *  too: the run's error goes to the owner, the cleanup's to the caller
     *  after it. (Was about actions, which no longer take cleanups.) */
    test("an effect that throws after registering a failing cleanup: the owner's handler gets the run's error, the caller the cleanup's", () => {
        const s = signal(0);
        const handled = [];
        let a;
        root((c) => {
            c.recover((e) => handled.push(e.error));
            a = c.effect((c) => {
                if (c.val(s) === 1) {
                    c.cleanup(() => {
                        throw "cleanup";
                    });
                    throw "run";
                }
            });
        });
        const err = catchOf(() => c.set(s, 1));
        expect(handled).toEqual(["run"]);
        expect(a.is(DISPOSED)).toBe(true);
        expect(err !== null && errorsOf(err)).toEqual(["cleanup"]);
    });

    /** Reads engine fields, so it runs against the source only. */
    describeSrc("subscriptions", () => {
        /** README, Spawn: a re-run drops the run in flight; README,
         *  Dependency tracking: reused deps are kept in place. A search spawn
         *  re-run on every keystroke before its fetch settles keeps one link. */
        test("a search spawn re-run 50 times before any fetch settles keeps one subscription per signal it reads", async () => {
            const q = signal("");
            const page = signal(0);
            let sp;
            root((c) => {
                sp = c.spawn(async (c) => {
                    c.val(q);
                    await c.suspend(new Promise(() => {}));
                    c.val(page);
                });
            });
            for (let i = 0; i < 50; i++) {
                c.set(q, "q" + i);
            }
            await settle();
            expect(subs(q)).toBe(1);
            expect(subs(page)).toBe(0);
            sp.dispose();
            expect(subs(q)).toBe(0);
        });
    });

    /** README, c.suspend(): "A re-run or disposal they cause waits until
     *  the continuation's synchronous code has run". A row that mounts a
     *  child after its fetch, while the same tick re-renders the list: the
     *  child is torn down with the row, once. */
    test("a row's fetch lands in the same tick as a list re-render: the row finishes its step, then goes with its child, once each", async () => {
        const items = signal([1]);
        const d = deferred();
        const e = deferred();
        const log = [];
        root((c) => {
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.spawn(async (c) => {
                        c.cleanup(() => log.push("row" + it));
                        await c.suspend(d.promise);
                        c.effect((c) => c.cleanup(() => log.push("child" + it)));
                        log.push("mounted" + it);
                    });
                }
            });
        });
        e.promise.then(() => c.set(items, [2]));
        d.resolve();
        e.resolve();
        await settle();
        expect(log).toEqual(["mounted1", "child1", "row1", "mounted2"]);
    });
});

describe("documented teardown details", () => {
    /** README, c.finalize(): "Multiple finalize calls accumulate and run
     *  forward in registration order"; cleanups run in reverse; on dispose
     *  of a run in flight: abort, finalizers, children, cleanups. */
    test("unmounting a spawn in flight with two finalizers and two cleanups: abort, finalizers forward, child, cleanups reversed", () => {
        const log = [];
        const app = root((c) => {
            c.spawn(async (c) => {
                c.controller().signal.addEventListener("abort", () => log.push("abort"));
                c.finalize(() => log.push("f1"));
                c.finalize(() => log.push("f2"));
                c.cleanup(() => log.push("c1"));
                c.cleanup(() => log.push("c2"));
                c.effect((c) => c.cleanup(() => log.push("child")));
                await c.suspend(new Promise(() => {}));
            });
        });
        app.dispose();
        expect(log).toEqual(["abort", "f1", "f2", "child", "c2", "c1"]);
    });

    /** README, Stale activation safety: "When a task is disposed, the nodes
     *  waiting on it are rejected once the disposal has finished, with a
     *  Defect of type PANIC". A task disposed on its own by its root's code,
     *  awaited by a sibling spawn. */
    test("a task disposed on its own while a sibling spawn awaits it: the spawn's handler gets the PANIC after the task's cleanup", async () => {
        const d = deferred();
        const log = [];
        let t;
        root((c) => {
            t = c.task(async (c) => {
                c.cleanup(() => log.push("task cleanup"));
                return await c.suspend(d.promise);
            });
            c.spawn(async (c) => {
                c.recover((e) => log.push("spawn " + e.type + " " + said(e)));
                await c.suspend(t);
                log.push("never");
            });
        });
        t.dispose();
        await settle();
        expect(log).toEqual(["task cleanup", "spawn " + PANIC + " Awaited task was disposed"]);
    });

    /** Scheduling rule: a dispose made while running waits for the run; a
     *  compute disposed earlier in the same run still reads its value. */
    test("a compute disposed in an effect's run is still readable later in that run, and throws after", () => {
        const s = signal(1);
        let k, readLater, after;
        root((c) => {
            k = c.compute((c) => c.val(s) * 2);
            c.effect((c) => {
                if (c.val(s) === 2) {
                    k.dispose();
                    readLater = c.val(k);
                }
            });
        });
        c.set(s, 2);
        after = catchOf(() => k.get());
        expect(readLater).toBe(4);
        expect(k.is(DISPOSED)).toBe(true);
        expect(after).not.toBe(null);
    });

    /** README, c.cleanup(): "To get an 'on disposed' callback, register the
     *  cleanup in the scope above." A root-level cleanup runs once, last,
     *  after everything the root made, however often its effects re-ran. */
    test("a root's cleanup is the on-unmount hook: it runs once, after every child cleanup, however many re-runs happened", () => {
        const s = signal(0);
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("unmounted"));
            c.effect((c) => {
                c.val(s);
                c.cleanup(() => log.push("e"));
            });
        });
        for (let i = 1; i <= 5; i++) {
            c.set(s, i);
        }
        log.length = 0;
        app.dispose();
        expect(log).toEqual(["e", "unmounted"]);
    });

    /** UNSURE: a write in a root fn at idle whose flush runs an effect that calls the root's c.fatal(): the tree is torn down at once, while the fn still runs, and the write throws the FATAL; caught there, root() returns normally. A c.fatal() called in the fn itself waits for the fn to unwind and root() throws it (README, Fatal errors: "Its tree is torn down, once the code running in it has unwound: the outermost root() above it"). Should a flush started by a write inside a root fn also wait for the fn, and root() throw the FATAL, or is the write the flush's starter, as "It goes to whoever started the flush" says? */
    test("a write in a root fn whose effect calls the root's c.fatal(): the teardown waits for the fn, and root() throws the FATAL", () => {
        const s = signal(0);
        const log = [];
        const err = catchOf(() =>
            root((c) => {
                c.cleanup(() => log.push("root cleanup"));
                c.effect((c) => {
                    if (c.val(s) === 1) {
                        c.fatal("F");
                    }
                });
                try {
                    c.set(s, 1);
                } catch (e) {
                    log.push("write threw");
                }
                log.push("fn end");
            })
        );
        expect(log).toEqual(["fn end", "root cleanup"]);
        expect(isFatal(err)).toBe(true);
    });
});

describe("refresh() inside a subtree whose unmount waits", () => {
    /** FIXED 2026-11-22, was EDGE: refresh() of a task in flight whose root's unmount waits on a shielded save that awaits it drops the task's result for good, so the save never resumes and the root stays locked until dispose(true). Root cause: src/internal.js:1476 markStale() sets FLAG_STALE on a swept (FLAG_DISPOSING) task without queueing it, which is right for a frozen node, but isCurrent() (src/internal.js:5534) then treats the activation in flight as replaced and drops its settle, and a swept task never runs again. README, c.shield(): "the disposed subtree is frozen ... nothing in it starts a new run"; "A shield waits for whatever the activation awaits"; README, c.refresh(): a task in flight "is replaced, as on any re-run", but here nothing replaces it. */
    test("a retry (refresh) of a task while the root waits on a save that awaits it: the save still gets the value and the root goes", async () => {
        const d = deferred();
        const log = [];
        let t;
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            t = c.task(async (c) => await c.suspend(d.promise));
            c.spawn(async (c) => {
                c.shield();
                const v = await c.suspend(t);
                log.push("saved " + v);
            });
        });
        app.dispose();
        t.refresh();
        d.resolve(5);
        await settle();
        expect(log).toEqual(["saved 5", "root"]);
        expect(app.is(DISPOSED)).toBe(true);
    });

    /** Control: refresh() of a swept effect does not run it, and the
     *  waiting unmount still completes when the save ends. */
    test("control: refresh() of a sibling effect while the root waits on a save: no run, and the root goes when the save ends", async () => {
        const d = deferred();
        const log = [];
        let e;
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            e = c.effect(() => log.push("effect run"));
            c.spawn(async (c) => {
                c.shield();
                await c.suspend(d.promise);
                log.push("saved");
            });
        });
        app.dispose();
        e.refresh();
        d.resolve();
        await settle();
        expect(log).toEqual(["effect run", "saved", "root"]);
    });
});

describe("more list shapes", () => {
    /** README, Compute: the bound signature for a single dependency; README,
     *  Effect: a re-run disposes the previous run's children. A bound list
     *  effect with bound effect rows. */
    test("a bound list effect with bound effect rows: rows follow the list, each row's cleanup once, nothing runs after unmount", () => {
        const items = signal(["a", "b"]);
        const color = signal("red");
        const out = [];
        const log = [];
        const app = root((c) => {
            c.effect(items, (list, c) => {
                list.forEach((it, i) => {
                    c.effect(color, (col, c) => {
                        out[i] = it + ":" + col;
                        c.cleanup(() => log.push("clean " + it + ":" + col));
                    });
                });
            });
        });
        c.set(color, "blue");
        expect(out).toEqual(["a:blue", "b:blue"]);
        c.set(items, ["c"]);
        expect(log).toEqual(["clean a:red", "clean b:red", "clean b:blue", "clean a:blue"]);
        log.length = 0;
        app.dispose();
        expect(log).toEqual(["clean c:blue"]);
        c.set(color, "green");
        expect(out[0]).toBe("c:blue");
    });

    /** Stale activation safety: "A waiter that the same disposal tore down
     *  (a spawn and the task it awaits, owned by the same root) is not
     *  told". A row with a task and a spawn awaiting it, re-rendered. */
    test("rows that each own a task and a spawn awaiting it, re-rendered in flight: both aborted, nothing told, no handler asked", async () => {
        const items = signal([1, 2]);
        const log = [];
        root((c) => {
            c.recover((e) => log.push("root caught " + said(e)));
            c.effect((c) => {
                for (const it of c.val(items)) {
                    c.effect((c) => {
                        const t = c.task(async (c) => {
                            c.controller().signal.addEventListener("abort", () => log.push("task abort " + it));
                            return await c.suspend(new Promise(() => {}));
                        });
                        c.spawn(async (c) => {
                            c.recover((e) => log.push("spawn caught " + said(e)));
                            c.controller().signal.addEventListener("abort", () => log.push("spawn abort " + it));
                            await c.suspend(t);
                        });
                    });
                }
            });
        });
        c.set(items, [3]);
        await settle();
        expect(log).toEqual(["spawn abort 2", "task abort 2", "spawn abort 1", "task abort 1"]);
    });

    /** README, c.shield(): every save of a list finishes before the unmount;
     *  dispose(true) halfway ends the rest at once. */
    test("three rows saving, the unmount waits, one save ends, then dispose(true): every row's cleanup once, the rest dropped", async () => {
        const gates = [deferred(), deferred(), deferred()];
        const log = [];
        const app = root((c) => {
            c.cleanup(() => log.push("root"));
            gates.forEach((g, i) => {
                c.spawn(async (c) => {
                    c.cleanup(() => log.push("row" + i));
                    c.shield();
                    await c.suspend(g.promise);
                    log.push("saved" + i);
                });
            });
        });
        app.dispose();
        gates[1].resolve();
        await settle();
        expect(log).toEqual(["saved1"]);
        app.dispose(true);
        expect(log).toEqual(["saved1", "row2", "row1", "row0", "root"]);
        gates[0].resolve();
        gates[2].resolve();
        await settle();
        expect(log).toEqual(["saved1", "row2", "row1", "row0", "root"]);
    });

    /** README, Effect: nested effects; a list whose rows each own a
     *  conditional child, toggled per row. */
    test("rows with their own show/hide child: toggling one row's child does not touch the other rows", () => {
        const flags = [signal(true), signal(true)];
        const log = [];
        root((c) => {
            flags.forEach((f, i) => {
                c.effect((c) => {
                    c.cleanup(() => log.push("row" + i));
                    c.effect(f, (on, c) => {
                        if (on) {
                            c.effect((c) => c.cleanup(() => log.push("detail" + i)));
                        }
                    });
                });
            });
        });
        c.set(flags[0], false);
        expect(log).toEqual(["detail0"]);
        c.set(flags[0], true);
        c.set(flags[1], false);
        expect(log).toEqual(["detail0", "detail1"]);
    });
});

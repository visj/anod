import { describe, test, expect, errorsOf, thrown, deferred, DEV } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Effect, EffectReader, ReadonlySignal, Root } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);




/** A sync effect's context is the node itself, so the node creates as its context does. */
type EffectNode = Effect & EffectReader;

describe("revoke hooks run before cleanups", () => {
    const never = () => new Promise<number>(() => {});

    test("task re-run while its run is in flight", () => {
        const s = c.signal(0);
        const seen: boolean[] = [];
        const t = c.task((cx) => {
            cx.get(s);
            let revoked = false;
            cx.revoke(() => { revoked = true; });
            cx.cleanup(() => seen.push(revoked));
            cx.suspend(never(), (w) => w);
        });
        c.peek(t);
        c.set(s, 1);
        c.peek(t);
        expect(seen).toEqual([true]);
        c.dispose(t);
    });

    test("task dispose while its run is in flight", () => {
        const seen: boolean[] = [];
        const t = c.task((cx) => {
            let revoked = false;
            cx.revoke(() => { revoked = true; });
            cx.cleanup(() => seen.push(revoked));
            cx.suspend(never(), (w) => w);
        });
        c.peek(t);
        c.dispose(t);
        expect(seen).toEqual([true]);
    });

    test("spawn re-run while its run is in flight", () => {
        const s = c.signal(0);
        const seen: boolean[] = [];
        const sp = c.spawn((cx) => {
            cx.get(s);
            let revoked = false;
            cx.revoke(() => { revoked = true; });
            cx.cleanup(() => seen.push(revoked));
            cx.suspend(never(), () => { });
        });
        c.set(s, 1);
        expect(seen).toEqual([true]);
        c.dispose(sp);
    });

    test("spawn dispose while in flight, for its own cleanups and its children's", () => {
        const seen: string[] = [];
        const sp = c.spawn((cx) => {
            let revoked = false;
            cx.revoke(() => { revoked = true; });
            cx.cleanup(() => seen.push("own:" + revoked));
            cx.effect((cx2) => {
                cx2.cleanup(() => seen.push("child:" + revoked));
            });
            cx.suspend(never(), () => { });
        });
        c.dispose(sp);
        expect(seen).toEqual(["child:true", "own:true"]);
    });
});

describe("teardown runs revoke hooks, then defer, then children, then cleanups", () => {
    function inflight(s: ReadonlySignal<number>, log: string[]) {
        /** A callback suspend that never resolves keeps the run in
         *  flight, so its deferred fns are still pending. */
        return c.spawn((cx) => {
            const v = cx.get(s);
            cx.revoke(() => log.push("revoke" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            cx.defer(() => log.push("defer" + v));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child" + v));
            });
            cx.suspend(() => {});
        });
    }

    test("re-run of a run still in flight", () => {
        const s = c.signal(0);
        const log: string[] = [];
        inflight(s, log);
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "defer0", "child0", "cleanup0"]);
    });

    test("dispose of a run still in flight", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const e = inflight(s, log);
        c.dispose(e);
        expect(log).toEqual(["revoke0", "defer0", "child0", "cleanup0"]);
    });

    test("a task in flight is revoked before its cleanups, on re-run and dispose", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const t = c.task((cx) => {
            const v = cx.get(s);
            cx.revoke(() => log.push("revoke" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            cx.suspend(new Promise<number>(() => {}), (w) => w);
        });
        c.peek(t);
        c.set(s, 1);
        c.peek(t);
        c.dispose(t);
        expect(log).toEqual(["revoke0", "cleanup0", "revoke1", "cleanup1"]);
    });

    test("a task whose run settled drops its revoke hooks: its re-run and dispose run only the cleanups", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        const t = c.task((cx) => {
            const v = cx.get(s);
            cx.revoke(() => log.push("revoke" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            return Promise.resolve(v);
        });
        c.peek(t);
        await settle();
        c.set(s, 1);
        c.peek(t);
        await settle();
        c.dispose(t);
        expect(log).toEqual(["cleanup0", "cleanup1"]);
    });
});

describe("a cleanup error is a PANIC, raised once the teardown has finished", () => {
    test("every cleanup still runs, in reverse order, and the first error is raised", () => {
        const s = c.signal(0);
        const log: number[] = [];
        c.effect((cx) => {
            cx.get(s);
            cx.cleanup(() => log.push(1));
            cx.cleanup(() => {
                log.push(2);
                throw new Error("second");
            });
            cx.cleanup(() => {
                log.push(3);
                throw new Error("first");
            });
        });
        let caught = null;
        try {
            c.set(s, 1);
        } catch (err) {
            caught = err;
        }
        expect(log).toEqual([3, 2, 1]);
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("first");
    });

    test("a compute's re-run fails before its fn, and the next change runs it again", () => {
        const s = c.signal(0);
        let runs = 0;
        const comp = c.compute((cx) => {
            runs++;
            const v = cx.get(s);
            if (v === 0) {
                cx.cleanup(() => {
                    throw new Error("boom");
                });
            }
            return v * 10;
        });
        expect(c.peek(comp)).toBe(0);
        c.set(s, 1);
        expect((c.peek(comp) as Defect).type).toBe(Defect.Panic);
        expect(comp.is(Status.Error)).toBe(true);
        expect((c.peek(comp) as Defect<Error>).error.message).toBe("boom");
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(c.peek(comp)).toBe(20);
        expect(runs).toBe(2);
    });

    test("an effect's own recover handler catches the first, the writer gets the second, and the effect re-runs", () => {
        const s = c.signal(0);
        const caught: string[] = [];
        let runs = 0;
        const e = c.effect((cx) => {
            runs++;
            const v = cx.get(s);
            cx.recover((err) => {
                caught.push(v + ": " + (err.error as Error).message);
            });
            cx.cleanup(() => {
                throw new Error("own " + v);
            });
            cx.effect((cx2) => {
                cx2.cleanup(() => {
                    throw new Error("child " + v);
                });
            });
        });
        let thrown = null;
        try {
            c.set(s, 1);
        } catch (err) {
            thrown = err;
        }
        expect(runs).toBe(2);
        expect(caught).toEqual(["0: child 0"]);
        expect(e.is(Status.Disposed)).toBe(false);
        /** The second error of the teardown asks no handler: the writer gets it. */
        expect(thrown.type).toBe(Defect.Panic);
        expect(thrown.error.message).toBe("own 0");
        expect(thrown.inner).toBe(null);
    });

    test("an owner's handler gets what the effect's own handlers pass on, and the effect is disposed", () => {
        const s = c.signal(0);
        const caught: string[] = [];
        let runs = 0;
        let e!: Effect;
        c.root((r) => {
            r.recover((err) => {
                caught.push("root: " + (err.error as Error).message);
            });
            e = r.effect((cx) => {
                runs++;
                cx.get(s);
                cx.recover((err) => {
                    caught.push("own: " + (err.error as Error).message);
                    throw err;
                });
                cx.cleanup(() => {
                    throw new Error("boom");
                });
            });
        });
        c.set(s, 1);
        expect(caught).toEqual(["own: boom", "root: boom"]);
        expect(runs).toBe(1);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("an unhandled one reaches the writer, the effect is disposed, and the cleanup does not run again", () => {
        const s = c.signal(0);
        let calls = 0;
        let e!: Effect;
        c.root((r) => {
            e = r.effect((cx) => {
                if (cx.get(s) === 0) {
                    cx.cleanup(() => {
                        calls++;
                        throw new Error("boom");
                    });
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(calls).toBe(1);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("dispose() finishes the disposal, then throws what no handler took", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("child");
                    throw new Error("boom");
                });
            });
        });
        let caught = null;
        try {
            c.dispose(r);
        } catch (err) {
            caught = err;
        }
        expect(log).toEqual(["child", "root"]);
        expect(r.is(Status.Disposed)).toBe(true);
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("boom");
    });

    test("a disposed root's own handler takes its children's errors", () => {
        const caught: string[] = [];
        const r = c.root((r) => {
            r.recover((err) => {
                caught.push((err.error as Error).message);
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    throw new Error("boom");
                });
            });
        });
        expect(() => c.dispose(r)).not.toThrow();
        expect(caught).toEqual(["boom"]);
    });


    test("a failed first run keeps its own error when teardown throws", () => {
        let caught = null;
        try {
            c.effect((cx) => {
                cx.cleanup(() => {
                    throw new Error("cleanup");
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        throw new Error("child cleanup");
                    });
                });
                throw new Error("run");
            });
        } catch (err) {
            caught = err;
        }
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("run");
    });

    test("a failed re-run keeps its own error when its teardown throws, and the writer gets the teardown's", () => {
        const s = c.signal(0);
        const caught: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                caught.push((err.error as Error).message);
            });
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => {
                    if (v === 1) {
                        throw new Error("cleanup");
                    }
                });
                if (v === 1) {
                    throw new Error("run");
                }
            });
        });
        let thrown = null;
        try {
            c.set(s, 1);
        } catch (err) {
            thrown = err;
        }
        expect(caught).toEqual(["run"]);
        /** The cleanup of a node that failed already asks no handler: the writer gets it. */
        expect(thrown.type).toBe(Defect.Panic);
        expect(thrown.error.message).toBe("cleanup");
        expect(thrown.inner).toBe(null);
    });

    test("a deferred fn that throws fails the run it ends", () => {
        const s = c.signal(0);
        const caught: string[] = [];
        let e!: Effect;
        c.root((r) => {
            r.recover((err) => {
                caught.push((err.error as Error).message);
            });
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.defer(() => {
                    if (v === 1) {
                        throw new Error("defer");
                    }
                });
            });
        });
        expect(caught).toEqual([]);
        c.set(s, 1);
        expect(caught).toEqual(["defer"]);
        expect(e.is(Status.Disposed)).toBe(true);
    });
});

describe("a run that suspends is torn down by the next run", () => {
    const tick = () => new Promise((r) => setTimeout(r, 0));

    test("spawn whose suspending runs settle", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.spawn((cx) => {
            const v = cx.get(s);
            cx.cleanup(() => log.push("cleanup" + v));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child" + v));
            });
            cx.suspend(Promise.resolve(), () => { });
        });
        await tick();
        c.set(s, 1);
        expect(log).toEqual(["child0", "cleanup0"]);
        await tick();
        c.set(s, 2);
        expect(log).toEqual(["child0", "cleanup0", "child1", "cleanup1"]);
    });

    test("spawn still in flight", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.spawn((cx) => {
            const v = cx.get(s);
            cx.revoke(() => log.push("revoke" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            cx.defer(() => log.push("defer" + v));
            cx.suspend(new Promise(() => {}), () => { });
        });
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "defer0", "cleanup0"]);
    });

    test("task whose first run is still in flight", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        const t = c.task((cx) => {
            const v = cx.get(s);
            cx.cleanup(() => log.push("cleanup" + v));
            cx.suspend(new Promise(() => {}), (w) => w);
        });
        c.spawn((cx) => {
            cx.suspend(t, () => { });
        });
        await tick();
        c.set(s, 1);
        expect(log).toEqual(["cleanup0"]);
    });
});

describe("teardown order across a tree", () => {
    test("three levels: deepest first, siblings last-first, own cleanups last, on re-run and on dispose", () => {
        const log: string[] = [];
        const s = c.signal(0);
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => {
                cx.get(s);
                cx.cleanup(() => log.push("A"));
                cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("A1"));
                    cx2.effect((cx3) => {
                        cx3.cleanup(() => log.push("A1x"));
                    });
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("A2"));
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("B"));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["A2", "A1x", "A1", "A"]);
        log.length = 0;
        c.dispose(r);
        expect(log).toEqual(["B", "A2", "A1x", "A1", "A", "root"]);
    });

    test("a root's computes, effects and subscriptions go in reverse creation order, then its own cleanups in reverse", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("r1"));
            r.cleanup(() => log.push("r2"));
            r.compute((cx) => {
                cx.cleanup(() => log.push("k1"));
                return 1;
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("e1"));
                cx.compute((cx2) => {
                    cx2.cleanup(() => log.push("e1.k"));
                    return 1;
                });
                cx.effect((cx2) => cx2.cleanup(() => log.push("e1.e")));
            });
            r.compute((cx) => {
                cx.cleanup(() => log.push("k2"));
                return 1;
            });
            r.subscribe(r.signal(0), () => {});
        });
        c.dispose(r);
        c.dispose(r);
        expect(log).toEqual(["k2", "e1.e", "e1.k", "e1", "k1", "r2", "r1"]);
    });

    test("the cleanups of an effect's run, of its children and of its computes each run once per run", () => {
        const s = c.signal(0);
        const counts = { e: 0, k: 0, ch: 0, runs: 0 };
        const r = c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                counts.runs++;
                cx.cleanup(() => counts.e++);
                cx.compute((cx2) => {
                    cx2.cleanup(() => counts.k++);
                    return 1;
                });
                cx.effect((cx2) => cx2.cleanup(() => counts.ch++));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        c.set(s, 3);
        expect(counts).toEqual({ e: 3, k: 3, ch: 3, runs: 4 });
        c.dispose(r);
        expect(counts).toEqual({ e: 4, k: 4, ch: 4, runs: 4 });
    });

    test("a parent spawn and its child spawn in flight: parent revoke hook and deferred fn, the child's teardown, then the parent's cleanup", () => {
        const log: string[] = [];
        const never = new Promise(() => {});
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.revoke(() => log.push("P revoke"));
                cx.defer(() => log.push("P defer"));
                cx.cleanup(() => log.push("P cleanup"));
                cx.spawn((cx2) => {
                    cx2.revoke(() => log.push("C revoke"));
                    cx2.defer(() => log.push("C defer"));
                    cx2.cleanup(() => log.push("C cleanup"));
                    cx2.suspend(never, () => { });
                });
                cx.suspend(never, () => { });
            });
        });
        c.dispose(r);
        expect(log).toEqual(["P revoke", "P defer", "C revoke", "C defer", "C cleanup", "P cleanup"]);
    });

    test("an owner's re-run tears down a child spawn in flight: the child's revoke hook, deferred fn and cleanup, before the owner's cleanup", () => {
        const route = c.signal(0);
        const log: string[] = [];
        const owner = c.effect((cx) => {
            const v = cx.get(route);
            cx.cleanup(() => log.push("owner-cl" + v));
            cx.spawn((cx2) => {
                cx2.revoke(() => log.push("revoke" + v));
                cx2.defer(() => log.push("fin" + v));
                cx2.cleanup(() => log.push("cl" + v));
                cx2.suspend(new Promise(() => {}), () => { });
            });
        });
        c.set(route, 1);
        expect(log).toEqual(["revoke0", "fin0", "cl0", "owner-cl0"]);
        c.dispose(owner);
        expect(log).toEqual(["revoke0", "fin0", "cl0", "owner-cl0", "revoke1", "fin1", "cl1", "owner-cl1"]);
    });
});

describe("what a cleanup sees", () => {
    test("in a root's cleanup every child of every kind already reads DISPOSED", () => {
        const kids: { is(status: Status): boolean }[] = [];
        let seen;
        const r = c.root((r) => {
            kids.push(r.compute(() => 1), r.task(() => Promise.resolve(1)), r.effect(() => {}), r.spawn(() => Promise.resolve()), r.subscribe(r.signal(0), () => {}));
            r.cleanup(() => {
                seen = kids.map((k) => k.is(Status.Disposed));
            });
        });
        c.dispose(r);
        expect(seen).toEqual([true, true, true, true, true]);
    });

    test("on an owner's re-run the owner's cleanup reads c.is(DISPOSED) false, the replaced child's reads true", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                cx.cleanup(() => log.push("owner " + cx.is(Status.Disposed)));
                cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("child " + cx2.is(Status.Disposed)));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["child true", "owner false"]);
    });

    test("a spawn's cleanup reads DISPOSED on dispose and not on a re-run, and never LOADING", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push(v + ":" + cx.is(Status.Disposed) + ":" + cx.is(Status.Loading)));
                cx.suspend(new Promise(() => {}), () => { });
            });
        });
        c.set(s, 1);
        c.dispose(r);
        expect(log).toEqual(["0:false:false", "1:true:false"]);
    });

    test("a later child's cleanup can still read an earlier sibling compute during the root's teardown", () => {
        const s = c.signal(5);
        let seen = null;
        const r = c.root((r) => {
            const k = r.compute((cx) => cx.get(s) * 2);
            r.effect((cx) => {
                cx.cleanup(() => {
                    seen = c.peek(k);
                });
            });
        });
        c.dispose(r);
        expect(seen).toBe(10);
    });

    test("a root's cleanup that reads a compute it created throws, the other cleanups still run, and dispose() throws it", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            const k = r.compute(() => 5);
            r.cleanup(() => c.peek(k));
            r.cleanup(() => log.push("other"));
        });
        let err = null;
        try {
            c.dispose(r);
        } catch (e) {
            err = e;
        }
        expect(log).toEqual(["other"]);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("Cannot read a disposed node or yourself");
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("reads through c in a cleanup throw, for effects and computes, c.loading() with no argument too", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const out: string[] = [];
        const attempt = (tag: string, f: () => void) => {
            try {
                f();
                out.push(tag + ":ok");
            } catch (e) {
                out.push(tag + ":throws");
            }
        };
        c.root((r) => {
            const k = r.compute(() => 1);
            r.effect((cx) => {
                cx.get(t);
                cx.cleanup(() => {
                    attempt("e.val", () => cx.get(s));
                    attempt("e.rejected", () => cx.error(k));
                    attempt("e.pending0", () => cx.loading());
                });
            });
            const kk = r.compute((cx) => {
                cx.get(t);
                cx.cleanup(() => attempt("k.val", () => cx.get(s)));
                return 1;
            });
            r.effect((cx) => cx.get(kk));
        });
        c.set(t, 1);
        expect(out.slice().sort()).toEqual(["e.pending0:throws", "e.rejected:throws", "e.val:throws", "k.val:throws"]);
    });
});

describe("revoke hooks in a teardown", () => {
    const never = new Promise<number>(() => {});

    test("a revoke hook that registers a revoke hook, a deferred fn and a cleanup: each runs at once, on a spawn's re-run and dispose", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const sp = c.spawn((cx) => {
            const v = cx.get(s);
            cx.revoke(() => {
                log.push("revoke" + v);
                cx.revoke(() => log.push("inner-revoke" + v));
                cx.defer(() => log.push("inner-defer" + v));
                cx.cleanup(() => log.push("inner-cleanup" + v));
            });
            cx.defer(() => log.push("defer" + v));
            cx.cleanup(() => log.push("cleanup" + v));
            cx.suspend(never, () => { });
        });
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "inner-revoke0", "inner-defer0", "inner-cleanup0", "defer0", "cleanup0"]);
        log.length = 0;
        c.dispose(sp);
        expect(log).toEqual(["revoke1", "inner-revoke1", "inner-defer1", "inner-cleanup1", "defer1", "cleanup1"]);
    });

    test("a revoke hook of a lazy task whose loading run goes stale: what it registers runs at once, the run's own cleanup waits for the read", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const t = c.task((cx) => {
            const v = cx.get(s);
            cx.revoke(() => {
                log.push("revoke" + v);
                cx.revoke(() => log.push("inner-revoke" + v));
                cx.cleanup(() => log.push("inner-cleanup" + v));
            });
            cx.cleanup(() => log.push("cleanup" + v));
            cx.suspend(never, (w) => w);
        });
        c.peek(t);
        c.set(s, 1);
        expect(log).toEqual(["revoke0", "inner-revoke0", "inner-cleanup0"]);
        c.peek(t);
        expect(log).toEqual(["revoke0", "inner-revoke0", "inner-cleanup0", "cleanup0"]);
        c.dispose(t);
    });

    test("a child's cleanup that registers a revoke hook on its re-running owner: it runs at once, and never joins the next run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.effect((cx2) => {
                    // oxlint-disable-next-line anod/no-outer-context -- pins a child's cleanup registering on its owner
                    cx2.cleanup(() => cx.revoke(() => log.push("late" + v)));
                });
                cx.cleanup(() => log.push("own" + v));
                cx.suspend(never, () => { });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["late0", "own0"]);
        c.dispose(r);
        expect(log).toEqual(["late0", "own0", "late1", "own1"]);
    });

    test("a grandchild's cleanup that registers a revoke hook on the re-running grandparent: it runs at once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((top) => {
                const v = top.get(s);
                top.effect((mid) => {
                    mid.effect((leaf) => {
                        // oxlint-disable-next-line anod/no-outer-context -- pins a grandchild's cleanup registering on the grandparent
                        leaf.cleanup(() => top.revoke(() => log.push("leaf" + v)));
                    });
                });
                top.suspend(never, () => { });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["leaf0"]);
        c.dispose(r);
        expect(log).toEqual(["leaf0", "leaf1"]);
    });

    test("a cleanup that registers a revoke hook on another live node in flight: it joins that node's run, and runs when that run is revoked", () => {
        /** Changed 2026-11-29: a context is only for the code in its fn:
         *  the cleanup is a child's, made in the other node's fn, which
         *  re-runs alone, and registers on that node. */
        const s = c.signal(0);
        const seen: string[] = [];
        const keep = c.spawn((cx) => {
            cx.effect((cx2) => {
                const v = cx2.get(s);
                // oxlint-disable-next-line anod/no-outer-context -- pins a cleanup registering on another live node
                cx2.cleanup(() => cx.revoke(() => seen.push("late" + v)));
            });
            cx.suspend(never, () => { });
        });
        c.set(s, 1);
        expect(seen).toEqual([]);
        /** The owner's revoke hook runs first; the child's cleanup then
         *  registers on an owner in its teardown: at once. */
        c.dispose(keep);
        expect(seen).toEqual(["late0", "late1"]);
    });

    test("a spawn a cleanup creates during its owner's re-run registers its revoke hook live: it runs when that spawn goes, not at once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let O!: EffectNode;
        const r = c.root((r) => {
            (O as Effect) = r.effect((cx) => {
                const v = cx.get(s);
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        if (v === 0) {
                            O.spawn((n) => {
                                n.revoke(() => log.push("revoked"));
                                n.suspend(never, () => { });
                            });
                        }
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual([]);
        c.dispose(r);
        expect(log).toEqual(["revoked"]);
    });
});

describe("nodes and registrations a teardown makes", () => {
    /** A hook added in a teardown runs at once, on a re-run as on a
     *  disposal: it never joins the next run. */
    test("a cleanup that registers a cleanup: it runs at once, on a re-run as on dispose", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => {
                    log.push("c" + v);
                    cx.cleanup(() => log.push("cc" + v));
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["c0", "cc0"]);
        c.dispose(r);
        expect(log).toEqual(["c0", "cc0", "c1", "cc1"]);
    });

    test("a cleanup that registers a cleanup on the re-run of a spawn waiting in a step: it runs at once", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        const sp = c.spawn((cx) => {
            const n = cx.get(s);
            cx.cleanup(() => {
                log.push("c" + n);
                cx.cleanup(() => log.push("cc" + n));
            });
            cx.suspend(new Promise(() => {}), () => {});
        });
        await settle();
        c.set(s, 1);
        expect(log).toEqual(["c0", "cc0"]);
        c.dispose(sp);
    });

    test("a cleanup that registers a cleanup on a task's re-run: it runs at once, not at the next teardown", async () => {
        const s = c.signal(1);
        const log: string[] = [];
        const r = c.root((r) => {
            const t = r.task(s, (v, cx) => {
                log.push("run" + v);
                cx.cleanup(() => {
                    log.push("cleanup" + v);
                    cx.cleanup(() => log.push("inner" + v));
                });
                return Promise.resolve(v);
            });
            r.effect((cx) => { cx.get(t); });
        });
        await settle();
        c.set(s, 2);
        await settle();
        log.push("--");
        c.set(s, 3);
        await settle();
        expect(log).toEqual(["run1", "cleanup1", "inner1", "run2", "--", "cleanup2", "inner2", "run3"]);
        c.dispose(r);
    });

    test("a cleanup that registers a cleanup during disposal: it runs at once, for an effect, a spawn and a root", async () => {
        const log: string[] = [];
        const e = c.effect((cx) => {
            cx.cleanup(() => {
                log.push("e");
                cx.cleanup(() => log.push("e-inner"));
            });
        });
        const r = c.root((r) => {
            r.cleanup(() => {
                log.push("r");
                r.cleanup(() => log.push("r-inner"));
            });
            r.spawn((cx) => {
                cx.cleanup(() => {
                    log.push("s");
                    cx.cleanup(() => log.push("s-inner"));
                });
            });
        });
        await settle();
        c.dispose(e);
        c.dispose(r);
        log.push("after");
        expect(log).toEqual(["e", "e-inner", "s", "s-inner", "r", "r-inner", "after"]);
    });

    /** Regression: the teardown popped the node a cleanup added instead
     *  of the oldest child, which stayed alive as a stray child. */
    test("a child's cleanup that creates a node on the re-running owner does not keep an old child alive", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.effect((cx2) => {
                    log.push("A" + v + ":" + cx2.get(t));
                    cx2.cleanup(() => log.push("cleanA" + v));
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        if (v === 0) {
                            // oxlint-disable-next-line anod/no-outer-context -- regression: a child's cleanup makes a node on its re-running owner
                            cx.compute(() => log.push("N"));
                        }
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["A0:0", "N", "cleanA0", "A1:0"]);
        log.length = 0;
        c.set(t, 1);
        expect(log).toEqual(["cleanA1", "A1:1"]);
        c.dispose(r);
        expect(log).toEqual(["cleanA1", "A1:1", "cleanA1"]);
    });

    test("a node a child's cleanup creates on the re-running owner survives that re-run and goes with the next", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let O!: EffectNode;
        const r = c.root((r) => {
            (O as Effect) = r.effect((cx) => {
                const v = cx.get(s);
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        if (O.is(Status.Disposed)) {
                            return;
                        }
                        O.effect((n) => {
                            log.push("n" + v);
                            n.cleanup(() => log.push("nclean" + v));
                        });
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["n0"]);
        /** The child of run 1 was created after n0, so it goes first, and
         *  its cleanup makes n1 before n0 is disposed. */
        c.set(s, 2);
        expect(log).toEqual(["n0", "n1", "nclean0"]);
        c.dispose(r);
        expect(log).toEqual(["n0", "n1", "nclean0", "nclean1"]);
    });

    test("a node the owner's own cleanup creates on a re-run belongs to the next run", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => {
                    /** On dispose the owner is disposed already: creating would throw. */
                    if (cx.is(Status.Disposed)) {
                        return;
                    }
                    cx.effect((cx2) => {
                        log.push("N" + v + ":" + cx2.get(t));
                        cx2.cleanup(() => log.push("cleanN" + v));
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["N0:0"]);
        c.set(t, 1);
        expect(log).toEqual(["N0:0", "cleanN0", "N0:1"]);
        log.length = 0;
        c.set(s, 2);
        expect(log).toEqual(["cleanN0", "N1:1"]);
        c.dispose(r);
        expect(log).toEqual(["cleanN0", "N1:1", "cleanN1"]);
    });

    test("during a root's dispose, a cleanup that creates a child on a sibling not yet torn down: the child runs, and goes before that sibling's cleanups", () => {
        const log: string[] = [];
        const s = c.signal(0);
        let A!: EffectNode;
        const r = c.root((r) => {
            (A as Effect) = r.effect((cx) => {
                cx.cleanup(() => log.push("A"));
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("B");
                    A.effect((cx2) => {
                        log.push("N" + cx2.get(s));
                        cx2.cleanup(() => log.push("Nclean"));
                    });
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual(["B", "N0", "Nclean", "A"]);
        c.set(s, 1);
        expect(log.length).toBe(4);
    });

    test("a child's cleanup that disposes an earlier sibling not yet torn down: each is torn down once", () => {
        const log: string[] = [];
        let a!: Effect;
        const r = c.root((r) => {
            a = r.effect((cx) => {
                cx.cleanup(() => log.push("a"));
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    log.push("b");
                    cx.dispose(a);
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual(["b", "a"]);
    });

    test("a cleanup that disposes another root: that root goes once the cleanup returns, within the same dispose()", () => {
        const log: string[] = [];
        const r2 = c.root((r) => {
            r.cleanup(() => log.push("r2"));
            r.effect((cx) => cx.cleanup(() => log.push("r2-child")));
        });
        const r1 = c.root((r) => {
            r.cleanup(() => {
                log.push("r1");
                r.dispose(r2);
                log.push("r1-after");
            });
        });
        c.dispose(r1);
        expect(log).toEqual(["r1", "r1-after", "r2-child", "r2"]);
        expect(r2.is(Status.Disposed)).toBe(true);
    });

    test("a child's cleanup that disposes its owner during the owner's re-run: the re-run happens, then one teardown", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let o!: Effect;
        c.root((r) => {
            o = r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.cleanup(() => log.push("oclean" + v));
                cx.effect((cx2) => {
                    cx2.cleanup(() => {
                        log.push("aclean" + v);
                        if (v === 0) {
                            cx2.dispose(o);
                        }
                    });
                });
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "aclean0", "oclean0", "run1", "aclean1", "oclean1"]);
        expect(o.is(Status.Disposed)).toBe(true);
    });

    /** The development build reports stale code at its use of an ended
     *  context; in production `c` is the node, which runs a hook
     *  registered once it is disposed at once. */
    test("a late registration on a disposed node: c.cleanup() and c.defer() throw ENDED in the development build and run at once in production, creating a child throws ENDED", async () => {
        const d = deferred();
        const log: string[] = [];
        const attempt = (name: string, fn: () => unknown) => {
            try {
                fn();
            } catch (e) {
                log.push(name + (/run that has ended/.test((e as Error).message) ? " ENDED" : " threw"));
            }
        };
        const r = c.root((r) => {
            r.spawn((cx) => {
                /** A plain callback: nothing stops it. */
                d.promise.then(() => {
                    attempt("cleanup", () => cx.cleanup(() => log.push("late-cleanup")));
                    attempt("defer", () => cx.defer(() => log.push("late-defer")));
                    attempt("effect", () => cx.effect(() => log.push("zombie")));
                });
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        expect(log).toEqual(DEV
            ? ["cleanup ENDED", "defer ENDED", "effect ENDED"]
            : ["late-cleanup", "late-defer", "effect ENDED"]);
    });
});

describe("writes made by cleanups", () => {
    test("a child's cleanup writing during its root's dispose: a reader outside sees it after the teardown, a sibling in the tree never runs for it", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => log.push("A" + cx.get(s)));
            r.effect((cx) => {
                cx.cleanup(() => cx.set(s, 1));
            });
        });
        const out = c.effect((cx) => log.push("out" + cx.get(s)));
        c.dispose(r);
        expect(log).toEqual(["A0", "out0", "out1"]);
        c.dispose(out);
    });

    test("an effect's cleanup that writes its own dep on a re-run: the run reads the old value, then one more run", () => {
        const s = c.signal(0);
        const s2 = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const a = cx.get(s);
                const b = cx.get(s2);
                log.push(a + ":" + b);
                cx.cleanup(() => cx.set(s2, a + 1));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["0:0", "1:0", "1:1", "1:2"]);
        c.dispose(r);
    });

    test("the cleanup of a spawn waiting in a step writes through its c on a re-run: the write lands", async () => {
        const s = c.signal(0);
        const out = c.signal("none");
        const sp = c.spawn((cx) => {
            const n = cx.get(s);
            cx.cleanup(() => {
                cx.set(out, "cleanup " + n);
            });
            cx.suspend(new Promise(() => {}), () => {});
        });
        await settle();
        c.set(s, 1);
        expect(c.peek(out)).toBe("cleanup 0");
        c.dispose(sp);
    });

    test("a cleanup and a deferred fn that write signals a sibling reads: the writes land, nothing loops", () => {
        const s = c.signal(0);
        const cleaned = c.signal(0);
        const finalized = c.signal(0);
        const seen: number[][] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => cx.set(cleaned, v + 100));
                cx.defer(() => cx.set(finalized, v + 200));
            });
            r.effect((cx) => {
                seen.push([cx.get(cleaned), cx.get(finalized)]);
            });
        });
        c.set(s, 1);
        expect(c.peek(cleaned)).toBe(100);
        expect(c.peek(finalized)).toBe(201);
        expect(seen[seen.length - 1]).toEqual([100, 201]);
        c.dispose(r);
    });

    test("batch() inside a cleanup during an idle dispose: one flush for both writes", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const log: number[] = [];
        const r = c.root((r) => {
            r.cleanup(() => r.batch(() => {
                r.set(a, 1);
                r.set(b, 1);
            }));
        });
        const out = c.effect((cx) => log.push(cx.get(a) + cx.get(b)));
        c.dispose(r);
        expect(log).toEqual([0, 2]);
        c.dispose(out);
    });
});

describe("teardown errors reach the caller in the order they happened", () => {
    test("a root whose two children and own cleanup throw: dispose() throws one Defect, in teardown order", () => {
        const r = c.root((r) => {
            r.cleanup(() => {
                throw "root";
            });
            r.effect((cx) => cx.cleanup(() => {
                throw "row1";
            }));
            r.effect((cx) => cx.cleanup(() => {
                throw "row2";
            }));
        });
        const err = thrown(() => c.dispose(r));
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["row2", "row1", "root"]);
    });

    test("a root with a handler: the handler takes the first teardown error, dispose() throws the second", () => {
        const handled: unknown[] = [];
        const r = c.root((r) => {
            r.recover((e) => handled.push(e.error));
            r.effect((cx) => cx.cleanup(() => {
                throw "row1";
            }));
            r.effect((cx) => cx.cleanup(() => {
                throw "row2";
            }));
        });
        const err = thrown(() => c.dispose(r));
        expect(handled).toEqual(["row2"]);
        expect(errorsOf(err)).toEqual(["row1"]);
    });

    test("two roots disposed in one batch, each with two failing cleanups: the batch throws all four, in the order they happened", () => {
        const a = c.root((r) => {
            r.cleanup(() => {
                throw "a2";
            });
            r.cleanup(() => {
                throw "a1";
            });
        });
        const b = c.root((r) => {
            r.cleanup(() => {
                throw "b2";
            });
            r.cleanup(() => {
                throw "b1";
            });
        });
        const err = thrown(() => c.batch(() => {
            c.dispose(a);
            c.dispose(b);
        }));
        expect(errorsOf(err)).toEqual(["a1", "a2", "b1", "b2"]);
    });

    test("a cleanup that disposes another root whose cleanup throws: dispose() throws both, in the order the teardowns ended", () => {
        let r2!: Root;
        const r1 = c.root((r) => {
            r.cleanup(() => {
                r.dispose(r2);
                throw "r1";
            });
        });
        r2 = c.root((r) => {
            r.cleanup(() => {
                throw "r2";
            });
        });
        const err = thrown(() => c.dispose(r1));
        expect(errorsOf(err)).toEqual(["r1", "r2"]);
        expect(r2.is(Status.Disposed)).toBe(true);
    });

    test("each kind created from a root's cleanups during its disposal throws, and dispose() throws them all", () => {
        const log: string[] = [];
        const kinds = ["compute", "task", "effect", "spawn", "subscribe"] as const;
        const r = c.root((r) => {
            for (const k of kinds) {
                r.cleanup(() => {
                    log.push(k);
                    if (k === "subscribe") {
                        r.subscribe(r.signal(0), () => log.push("ran " + k));
                    } else {
                        (r[k] as (fn: () => void) => unknown)(() => log.push("ran " + k));
                    }
                });
            }
        });
        const err = thrown(() => c.dispose(r));
        expect(log).toEqual(["subscribe", "spawn", "effect", "task", "compute"]);
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err).map((e) => (e as Error).message)).toEqual(Array(5).fill("Cannot use the context of a run that has ended"));
    });

    test("a root's handler that creates a child while the root is being disposed: the creation error reaches the caller", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => {
                log.push("h:" + e.error);
                r.effect(() => log.push("created"));
            });
            r.cleanup(() => {
                throw "rc";
            });
        });
        const err = thrown(() => c.dispose(r));
        expect(log).toEqual(["h:rc"]);
        expect(err.error.message).toBe("Cannot use the context of a run that has ended");
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("an effect disposed on its own whose cleanup throws: its owner's handler takes it, and dispose() does not throw", () => {
        const errs: unknown[] = [];
        let a!: Effect;
        c.root((r) => {
            r.recover((e) => errs.push(e.error));
            a = r.effect((cx) => {
                cx.cleanup(() => {
                    throw "dz";
                });
            });
        });
        expect(() => c.dispose(a)).not.toThrow();
        expect(errs).toEqual(["dz"]);
        expect(a.is(Status.Disposed)).toBe(true);
    });

    test("an effect on the global c whose cleanup throws: dispose() throws it as a PANIC, and a second dispose() nothing", () => {
        const e = c.effect((cx) => {
            cx.cleanup(() => {
                throw "g";
            });
        });
        const err = thrown(() => c.dispose(e));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("g");
        expect(err.inner).toBe(null);
        expect(e.is(Status.Disposed)).toBe(true);
        expect(() => c.dispose(e)).not.toThrow();
    });

    /** Changed 2026-11-28 (back to 2026-11-22): a compute has no owner,
     *  so disposed on its own, its teardown's error is thrown by the
     *  flush; disposed by its root, the root's handler takes it. */
    test("a compute disposed on its own whose cleanup throws: the flush throws it, and its root's handler takes it only when the root disposes it", () => {
        const errs: unknown[] = [];
        let k!: Compute<number>;
        const r = c.root((r) => {
            r.recover((e) => errs.push(e.error));
            k = r.compute((cx) => {
                cx.cleanup(() => {
                    throw "kc";
                });
                return 1;
            });
            r.compute((cx) => {
                cx.cleanup(() => {
                    throw "kc2";
                });
                return 1;
            });
        });
        expect(thrown(() => c.dispose(k)).error).toBe("kc");
        expect(errs).toEqual([]);
        expect(() => c.dispose(r)).not.toThrow();
        expect(errs).toEqual(["kc2"]);
    });

    test("an effect that fails on a re-run through a compute it reads: the cleanups of the old run and of the failed run each run once", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const errs: unknown[] = [];
        let a!: Effect;
        c.root((r) => {
            r.recover((e) => errs.push(e.error));
            const k = r.compute((cx) => {
                if (cx.get(s) === 1) {
                    throw "kx";
                }
                return cx.get(s);
            });
            a = r.effect((cx) => {
                cx.cleanup(() => log.push("pre"));
                const v = cx.get(k);
                cx.cleanup(() => log.push("post" + v));
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["post0", "pre", "pre"]);
        expect(errs).toEqual(["kx"]);
        expect(a.is(Status.Disposed)).toBe(true);
    });

    test("a throw inside a batch inside a cleanup: the teardown finishes, and the error surfaces once", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => cx.cleanup(() => {
                cx.batch(() => {
                    throw "inner";
                });
            }));
            r.cleanup(() => log.push("root"));
        });
        const err = thrown(() => c.dispose(r));
        expect(log).toEqual(["root"]);
        expect(errorsOf(err)).toEqual(["inner"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

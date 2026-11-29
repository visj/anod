import { describe, test, expect, isFatal } from "#test-runner";
import { c, Status, Defect } from "#anod";
import type { Effect } from "#anod";

/**
 * Which tree a c.fatal() ends, from where it is called. The error shape
 * and how the Fatal reaches the caller are in error-model.test.js.
 */

/** Runs fn, and returns what it threw, or null. */
function thrown(fn: any) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

describe("the tree a c.fatal() ends", () => {
    test("c.fatal() in a root nested in an effect ends only the nested root: the effect lives and re-runs", () => {
        const s = c.signal(0);
        const log: any[] = [];
        let outer!: Effect;
        let inner: any = null;
        c.root((r) => {
            outer = r.effect((cx) => {
                log.push("outer" + cx.get(s));
                if (inner === null) {
                    inner = c.root((r2) => {
                        r2.effect((cx2) => {
                            if (cx2.get(s) === 1) {
                                cx2.fatal("IF");
                            }
                        });
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(inner.is(Status.Disposed)).toBe(true);
        expect(outer.is(Status.Disposed)).toBe(false);
        c.set(s, 2);
        expect(log).toEqual(["outer0", "outer1", "outer2"]);
    });

    test("c.fatal() in a child of an effect on the global c ends that effect's tree, children first; another unowned effect lives", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const top = c.effect((cx) => {
            cx.cleanup(() => log.push("top"));
            cx.effect((cx2) => {
                cx2.cleanup(() => log.push("child"));
                if (cx2.get(s) === 1) {
                    cx2.fatal("F");
                }
            });
        });
        const other = c.effect((cx) => {
            log.push("other" + cx.get(s));
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        /** The child re-ran first, so its old run's cleanup ran then. */
        expect(log).toEqual(["other0", "child", "other1", "child", "top"]);
        expect(top.is(Status.Disposed)).toBe(true);
        expect(other.is(Status.Disposed)).toBe(false);
        c.dispose(other);
    });

    test("c.fatal() in an effect's own recover handler: the root's handler is not asked, and the tree goes", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const r = c.root((r) => {
            r.recover(() => log.push("root-handler"));
            r.effect((cx) => {
                cx.recover((e) => {
                    log.push("own");
                    cx.fatal("esc:" + e.error);
                });
                if (cx.get(s) === 1) {
                    throw "boom";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(Defect.Fatal);
        expect(err.error).toBe("esc:boom");
        expect(log).toEqual(["own"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("c.fatal() in a finalizer of a completed run ends the tree", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("rc"));
            r.effect((cx) => {
                const v = cx.get(s);
                cx.finalize(() => {
                    log.push("fin" + v);
                    if (v === 1) {
                        cx.fatal("FF");
                    }
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(Defect.Fatal);
        expect(log).toEqual(["fin0", "fin1", "rc"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    /** A root fn is a run: its write is flushed when the fn returns, so the
     *  teardown and the Fatal come after the fn, through root(). */
    test("a write in a root fn whose effect calls the root's c.fatal(): the teardown waits for the fn, and root() throws the Fatal", () => {
        const s = c.signal(0);
        const log: any[] = [];
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => {
                    if (cx.get(s) === 1) {
                        cx.fatal("F");
                    }
                });
                try {
                    r.set(s, 1);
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

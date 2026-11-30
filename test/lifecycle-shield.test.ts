import { describe, test, expect, isFatal, thrown, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { TRACKING } from "#anod-internal";
import type { Compute, Effect, EffectReader, RootContext, Signal, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * How c.shield(true) holds the lifecycle of the nodes around it: an owner
 * whose re-run waits, a disposal that waits and freezes its subtree, and
 * what runs, reads and fails in a held subtree until its teardown. The
 * basics are in shield.test.js.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};


/** A spawn that shields and waits on `promise`, logging its cleanup and its end. */
function shielded(c: RootContext, promise: PromiseLike<unknown>, log: unknown[] | null, name: string) {
    return c.spawn((c) => {
        c.shield(true);
        if (log) {
            c.cleanup(() => log.push("clean:" + name));
        }
        c.suspend(promise, () => {
            if (log) {
                log.push("end:" + name);
            }
        });
    });
}


describe("owners held by a shield", () => {
    test("two shields under one owner: the owner re-runs once both have ended", async () => {
        const route = c.signal(0);
        const d1 = deferred();
        const d2 = deferred();
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(route);
                log.push("owner" + v);
                if (v === 0) {
                    shielded(cx, d1.promise, log, "s1");
                    shielded(cx, d2.promise, log, "s2");
                }
            });
        });
        c.set(route, 1);
        d1.resolve();
        await settle();
        expect(log).toEqual(["owner0", "end:s1"]);
        d2.resolve();
        await settle();
        expect(log).toEqual(["owner0", "end:s1", "end:s2", "clean:s2", "clean:s1", "owner1"]);
    });

    test("two shields under one owner: forcing one keeps the owner held until the other ends", async () => {
        const route = c.signal(0);
        const d2 = deferred();
        const log: string[] = [];
        let s1;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(route);
                log.push("owner" + v);
                if (v === 0) {
                    s1 = shielded(cx, new Promise(() => {}), null, "s1");
                    shielded(cx, d2.promise, log, "s2");
                }
            });
        });
        c.set(route, 1);
        c.dispose(s1, true);
        expect(log).toEqual(["owner0"]);
        d2.resolve();
        await settle();
        expect(log).toEqual(["owner0", "end:s2", "clean:s2", "owner1"]);
    });

    test("nested shields: the owner re-runs once, after whichever of them ends last", async () => {
        for (const innerFirst of [true, false]) {
            const s = c.signal(0);
            const outer = deferred();
            const inner = deferred();
            const log: string[] = [];
            c.root((r) => {
                r.effect((cx) => {
                    const v = cx.get(s);
                    log.push("A" + v);
                    if (v === 0) {
                        cx.spawn((cx2) => {
                            cx2.shield(true);
                            cx2.spawn((cx3) => {
                                cx3.shield(true);
                                cx3.suspend(inner.promise, () => {
                                    log.push("inner");
                                });
                            });
                            cx2.suspend(outer.promise, () => {
                                log.push("outer");
                            });
                        });
                    }
                });
            });
            c.set(s, 1);
            (innerFirst ? inner : outer).resolve();
            await settle();
            expect(log).toEqual(["A0", innerFirst ? "inner" : "outer"]);
            (innerFirst ? outer : inner).resolve();
            await settle();
            expect(log).toEqual(innerFirst ? ["A0", "inner", "outer", "A1"] : ["A0", "outer", "inner", "A1"]);
        }
    });

    /** The outer node is a shielded spawn whose own dep changes: its re-run
     *  waits for its own step and for its shielded child's. */
    test("nested shields: the outer ends first, its change waits for the inner shield, then it re-runs once", async () => {
        const s = c.signal(1);
        const ds: Deferred<unknown>[] = [];
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.shield(true);
                log.push("outer " + v);
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    const d = deferred();
                    ds.push(d);
                    cx2.suspend(d.promise, () => {
                        log.push("inner done " + v);
                    });
                });
                cx.suspend(Promise.resolve(), () => {
                    log.push("outer done " + v);
                });
            });
        });
        await settle();
        c.set(s, 2);
        await settle();
        expect(log).toEqual(["outer 1", "outer done 1"]);
        ds[0].resolve();
        await settle();
        expect(log).toEqual(["outer 1", "outer done 1", "inner done 1", "outer 2", "outer done 2"]);
        c.dispose(r, true);
    });

    test("two stale owners on the path: the topmost re-runs once, and the middle one is replaced without running", async () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const va = cx.get(a);
                log.push("A" + va);
                cx.effect((cx2) => {
                    const vb = cx2.get(b);
                    log.push("B" + va + vb);
                    if (va === 0 && vb === 0) {
                        shielded(cx2, d.promise, null, "s");
                    }
                });
            });
        });
        c.set(b, 1);
        c.set(a, 1);
        expect(log).toEqual(["A0", "B00"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["A0", "B00", "A1", "B11"]);
    });

    test("only the middle owner stale: it re-runs once, and the top does not", async () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                log.push("A" + cx.get(a));
                cx.effect((cx2) => {
                    const vb = cx2.get(b);
                    log.push("B" + vb);
                    if (vb === 0) {
                        shielded(cx2, d.promise, null, "s");
                    }
                });
            });
        });
        c.set(b, 1);
        d.resolve();
        await settle();
        expect(log).toEqual(["A0", "B0", "B1"]);
    });

    /** Regression: the replay queued only the topmost pending owner; when
     *  it turned out unchanged, the stale shielded child was never queued
     *  and stayed stuck. */
    test("a shielded child's deferred re-run is not lost when its owner turns out unchanged", async () => {
        const s1 = c.signal(0);
        const s2 = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        c.root((r) => {
            const parity = r.compute((cx) => cx.get(s2) % 2);
            r.effect((cx) => {
                log.push("O" + cx.get(parity));
                cx.spawn((cx2) => {
                    const v = cx2.get(s1);
                    log.push("S" + v);
                    if (v === 0) {
                        cx2.shield(true);
                        cx2.suspend(d.promise, () => {
                            log.push("Send" + v);
                        });
                    }
                });
            });
        });
        c.set(s1, 1);
        c.set(s2, 2);
        d.resolve();
        await settle();
        expect(log).toEqual(["O0", "S0", "Send0", "S1"]);
        c.set(s1, 2);
        expect(log).toEqual(["O0", "S0", "Send0", "S1", "S2"]);
    });

    test("a stale middle owner held by a shield re-runs when the top owner turns out unchanged", async () => {
        const s1 = c.signal(0);
        const s2 = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        c.root((r) => {
            const parity = r.compute((cx) => cx.get(s2) % 2);
            r.effect((cx) => {
                cx.get(parity);
                cx.effect((cx2) => {
                    const v = cx2.get(s1);
                    log.push("M" + v);
                    if (v === 0) {
                        shielded(cx2, d.promise, null, "s");
                    }
                });
            });
        });
        c.set(s1, 1);
        c.set(s2, 2);
        d.resolve();
        await settle();
        expect(log).toEqual(["M0", "M1"]);
    });

    test("a shielded spawn whose dep changes while its owner's re-run waits: the owner re-runs, and the spawn is replaced rather than re-run", async () => {
        const route = c.signal(0);
        const dep = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(route);
                log.push("owner" + v);
                cx.spawn((cx2) => {
                    const x = cx2.get(dep);
                    log.push("spawn" + v + ":" + x);
                    if (v === 0 && x === 0) {
                        cx2.shield(true);
                        cx2.suspend(d.promise, () => {
                            log.push("done");
                        });
                    }
                });
            });
        });
        c.set(dep, 1);
        c.set(route, 1);
        d.resolve();
        await settle();
        expect(log).toEqual(["owner0", "spawn0:0", "done", "owner1", "spawn1:1"]);
    });

    test("a middle owner disposed while held, with a stale owner above: torn down once the shield ends, then the owner re-runs once", async () => {
        const a = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let B;
        const r = c.root((r) => {
            r.effect((cx) => {
                const va = cx.get(a);
                log.push("A" + va);
                B = cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("cleanB" + va));
                    if (va === 0) {
                        shielded(cx2, d.promise, log, "s");
                    }
                });
            });
        });
        c.dispose(B);
        c.set(a, 1);
        expect(log).toEqual(["A0"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["A0", "end:s", "clean:s", "cleanB0", "A1"]);
        c.dispose(r);
        expect(log).toEqual(["A0", "end:s", "clean:s", "cleanB0", "A1", "cleanB1"]);
    });

    test("an owner whose re-run waits on a shield, then is disposed: torn down when the shield ends, never re-run", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let owner!: Effect;
        c.root((r) => {
            owner = r.effect((cx) => {
                log.push("O" + cx.get(s));
                cx.cleanup(() => log.push("Oclean"));
                shielded(cx, d.promise, log, "s");
            });
        });
        c.set(s, 1);
        c.dispose(owner);
        expect(owner.is(Status.Disposed)).toBe(false);
        d.resolve();
        await settle();
        expect(log).toEqual(["O0", "end:s", "clean:s", "Oclean"]);
        expect(owner.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log.length).toBe(4);
    });

    test("an owner whose re-run waits on a shield, then is force-disposed: torn down now, never re-run", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let owner!: Effect;
        c.root((r) => {
            owner = r.effect((cx) => {
                log.push("owner" + cx.get(s));
                shielded(cx, d.promise, log, "s");
            });
        });
        c.set(s, 1);
        c.dispose(owner, true);
        expect(log).toEqual(["owner0", "clean:s"]);
        d.resolve();
        await settle();
        c.set(s, 2);
        expect(log).toEqual(["owner0", "clean:s"]);
        expect(owner.is(Status.Disposed)).toBe(true);
    });

    test("dispose(true) of the shielded child releases the owner's deferred re-run at once", () => {
        const route = c.signal(0);
        const log: string[] = [];
        let sp!: Spawn;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(route);
                log.push("owner" + v);
                if (v === 0) {
                    sp = shielded(cx, new Promise(() => {}), log, "s");
                }
            });
        });
        c.set(route, 1);
        expect(log).toEqual(["owner0"]);
        c.dispose(sp, true);
        expect(log).toEqual(["owner0", "clean:s", "owner1"]);
        expect(sp.is(Status.Disposed)).toBe(true);
        c.set(route, 2);
        expect(log).toEqual(["owner0", "clean:s", "owner1", "owner2"]);
    });

    test("dispose(true) of a waiting middle owner whose shield is a grandchild: the grandparent's deferred re-run follows", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let M;
        c.root((r) => {
            r.effect((cx) => {
                log.push("top" + cx.get(s));
                if (cx.get(s) > 0) {
                    return;
                }
                M = cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("M"));
                    cx2.effect((cx3) => {
                        shielded(cx3, d.promise, log, "s");
                    });
                });
            });
        });
        c.set(s, 1);
        c.dispose(M);
        expect(log).toEqual(["top0"]);
        c.dispose(M, true);
        expect(log).toEqual(["top0", "clean:s", "M", "top1"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["top0", "clean:s", "M", "top1"]);
    });

    test("refresh() of an owner held by a shield runs it once, after the shield ends", async () => {
        const d = deferred();
        const log: string[] = [];
        let A;
        let n = 0;
        c.root((r) => {
            A = r.effect((cx) => {
                const me = ++n;
                log.push("A" + me);
                if (me === 1) {
                    shielded(cx, d.promise, log, "s");
                }
            });
        });
        c.refresh(A);
        c.refresh(A);
        expect(log).toEqual(["A1"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["A1", "end:s", "clean:s", "A2"]);
    });

    test("a sync shielded child that writes its owner's dep: the owner re-runs once, after the child's run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("O" + v);
                cx.effect((cx2) => {
                    cx2.shield(true);
                    if (v === 0) {
                        cx2.set(s, 1);
                    }
                    log.push("C" + v);
                });
            });
        });
        expect(log).toEqual(["O0", "C0", "O1", "C1"]);
    });

    test("a shield released from another tree's cleanup replays the owner in that flush", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let release!: (value: unknown) => void;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("A" + v);
                if (v === 0) {
                    cx.spawn((cx2) => {
                        cx2.shield(true);
                        cx2.suspend((res) => {
                            release = res;
                        });
                    });
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["A0"]);
        const other = c.root((r) => r.cleanup(() => release(1)));
        c.dispose(other);
        expect(log).toEqual(["A0", "A1"]);
    });

    test("a shield ending inside a batch: the owner's re-run waits for the batch and sees its writes", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const log: string[] = [];
        let release!: (value: unknown) => void;
        c.root((r) => {
            r.effect((cx) => {
                log.push("A" + cx.get(s) + ":" + cx.get(t));
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    return cx2.suspend((res) => (release = res));
                });
            });
        });
        c.set(s, 1);
        c.batch(() => {
            release(1);
            c.set(t, 1);
        });
        expect(log).toEqual(["A0:0", "A1:1"]);
    });

    test("a stale owner whose shielded spawn fails, handled by the owner: the spawn goes, then the owner re-runs once", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("A" + v);
                cx.recover((e) => log.push("rec:" + e.error));
                if (v === 0) {
                    cx.spawn((cx2) => {
                        cx2.shield(true);
                        cx2.cleanup(() => log.push("Sclean"));
                        cx2.suspend(d.promise, () => {});
                    });
                }
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["A0"]);
        d.reject("bad");
        await settle();
        expect(log).toEqual(["A0", "rec:bad", "Sclean", "A1"]);
    });

});

describe("shields are never left locked", () => {
    test("c.shield(true) outside a run, through a kept context, in a cleanup, a finalizer or a recover handler, holds nothing", () => {
        const s = c.signal(0);
        const log: (number | string)[] = [];
        let saved!: EffectReader;
        const r = c.root((r) => {
            r.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- pins that a kept context's shield holds nothing
                saved = cx;
                const v = cx.get(s);
                log.push(v);
                cx.cleanup(() => cx.shield(true));
                cx.finalize(() => cx.shield(true));
                cx.recover(() => {
                    cx.shield(true);
                    log.push("rec");
                });
                if (v === 1) {
                    throw "x";
                }
            });
        });
        saved.shield(true);
        c.set(s, 1);
        saved.shield(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, "rec", 2]);
        c.dispose(r);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("c.shield(true) in a bound spawn's first run, before its first suspend, still holds", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        const sp = c.spawn(s, (v, cx) => {
            cx.shield(true);
            cx.suspend(d.promise, () => {
                log.push("end" + v);
            });
        });
        c.dispose(sp);
        expect(sp.is(Status.Disposed)).toBe(false);
        d.resolve();
        await settle();
        expect(log).toEqual(["end0"]);
        expect(sp.is(Status.Disposed)).toBe(true);
    });

    test("a shielded callback suspend that delivers at once, or whose source throws, leaves nothing locked", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => log.push("caught " + e.error));
            r.effect((cx) => {
                log.push("owner" + cx.get(s));
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.suspend((resolve) => resolve(1));
                });
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.suspend(() => {
                        throw "src";
                    });
                });
            });
        });
        c.set(s, 1);
        c.dispose(r);
        expect(log).toEqual(["owner0", "caught src", "owner1", "caught src"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

});

describe("a disposal held by a shield", () => {
    test("a cleanup the shielded step registers after the dispose runs once, at the teardown, children first", async () => {
        const d = deferred();
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.cleanup(() => log.push("spawn"));
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    log.push("done");
                    cx.cleanup(() => log.push("late"));
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("sib"));
            });
        });
        c.dispose(r);
        expect(log).toEqual([]);
        d.resolve();
        await settle();
        expect(log).toEqual(["done", "sib", "late", "spawn", "root"]);
        c.dispose(r);
        c.dispose(r, true);
        expect(log.length).toBe(5);
    });

    test("a child the shielded step creates runs once, does not react to changes, and goes before the spawn's cleanup", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => log.push("spawn"));
                cx.suspend(d1.promise, () => {
                    cx.effect((cx2) => {
                        log.push("child" + cx2.get(s));
                        cx2.cleanup(() => log.push("child-clean"));
                    });
                    cx.set(s, 1);
                    cx.suspend(d2.promise, () => {
                        log.push("end");
                    });
                });
            });
        });
        c.dispose(r);
        d1.resolve();
        await settle();
        c.set(s, 2);
        expect(log).toEqual(["child0"]);
        d2.resolve();
        await settle();
        expect(log).toEqual(["child0", "end", "child-clean", "spawn", "root"]);
    });

    test("a child the shielded step creates that shields too holds the disposal", async () => {
        const d1 = deferred();
        const d2 = deferred();
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d1.promise, () => {
                    shielded(cx, d2.promise, log, "inner");
                    log.push("outer-done");
                });
            });
        });
        c.dispose(r);
        d1.resolve();
        await settle();
        expect(log).toEqual(["outer-done"]);
        expect(r.is(Status.Disposed)).toBe(false);
        d2.resolve();
        await settle();
        expect(log).toEqual(["outer-done", "end:inner", "clean:inner", "root"]);
    });

    test("a root the shielded step creates is its own tree: not frozen, and not disposed with the held root", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let inner;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    inner = cx.root((r2) => {
                        r2.effect((cx2) => log.push("inner" + cx2.get(s)));
                    });
                    cx.set(s, 1);
                });
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        expect(r.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["inner0", "inner1"]);
        c.set(s, 2);
        expect(log).toEqual(["inner0", "inner1", "inner2"]);
        c.dispose(inner);
    });

    test("a child disposed on its own while its owner's disposal waits goes now, once, and the teardown disposes the rest", async () => {
        const d = deferred();
        const log: string[] = [];
        let a;
        const r = c.root((r) => {
            a = r.effect((cx) => cx.cleanup(() => log.push("a")));
            r.effect((cx) => cx.cleanup(() => log.push("b")));
            shielded(r, d.promise, log, "s");
        });
        c.dispose(r);
        c.dispose(a);
        expect(log).toEqual(["a"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["a", "end:s", "clean:s", "b"]);
    });

    test("refresh() of a frozen effect, an EAGER compute or the shielded spawn itself runs nothing, during or after the hold", async () => {
        const d = deferred();
        const log: string[] = [];
        let E, K, sp;
        const r = c.root((r) => {
            E = r.effect(() => log.push("E"));
            K = r.compute(() => log.push("K"), void 0, Mode.Eager);
            sp = r.spawn((cx) => {
                log.push("S");
                cx.shield(true);
                cx.suspend(d.promise, () => {});
            });
        });
        c.dispose(r);
        c.refresh(E);
        c.refresh(K);
        c.refresh(sp);
        expect(log).toEqual(["E", "K", "S"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["E", "K", "S"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("an EAGER compute of a frozen subtree does not re-run on a change, keeps is(EAGER), and is torn down once", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let k!: Compute<void | undefined>;
        const r = c.root((r) => {
            k = r.compute((cx) => {
                log.push("k" + cx.get(s));
                cx.cleanup(() => log.push("cleanK"));
            }, void 0, Mode.Eager);
            shielded(r, d.promise, log, "s");
        });
        c.dispose(r);
        c.set(s, 1);
        expect(log).toEqual(["k0"]);
        // @ts-expect-error: is() takes a Status; this pins what other values read
        expect(k.is(Mode.Eager)).toBe(true);
        d.resolve();
        await settle();
        expect(log).toEqual(["k0", "end:s", "clean:s", "cleanK"]);
    });

    test("an EAGER compute of a frozen subtree gives a reader outside it its last value", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: unknown[] = [];
        let comp!: Compute<number>;
        const r = c.root((r) => {
            comp = r.compute((cx) => cx.get(s) * 10, void 0, Mode.Eager);
            shielded(r, d.promise, null, "s");
        });
        const e = c.effect((cx) => log.push(cx.get(comp)));
        c.dispose(r);
        c.set(s, 1);
        expect(log).toEqual([0]);
        expect(c.peek(comp)).toBe(0);
        d.resolve();
        await settle();
        c.dispose(e);
    });

    test("an EAGER compute the shielded step creates runs once, is(EAGER), and does not re-run on a change", async () => {
        const s = c.signal(0);
        const d1 = deferred();
        const d2 = deferred();
        const log: string[] = [];
        let eager = null;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d1.promise, () => {
                    const k = cx.compute((cx2) => {
                        log.push("E" + cx2.get(s));
                        return 0;
                    }, void 0, Mode.Eager);
                    // @ts-expect-error: is() takes a Status; this pins what other values read
                    eager = k.is(Mode.Eager);
                    cx.suspend(d2.promise, () => {});
                });
            });
        });
        c.dispose(r);
        d1.resolve();
        await settle();
        c.set(s, 1);
        expect(log).toEqual(["E0"]);
        expect(eager).toBe(true);
        d2.resolve();
        await settle();
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("an EAGER compute under a nested owner is frozen once another shield of the tree releases, and keeps its last value", async () => {
        const s = c.signal(0);
        const d1 = deferred();
        const d2 = deferred();
        const log: string[] = [];
        let k!: Compute<number | undefined>;
        const r = c.root((r) => {
            r.effect((cx) => {
                k = cx.compute((cx2) => {
                    log.push("k" + cx2.get(s));
                    return cx2.get(s);
                }, void 0, Mode.Eager);
                shielded(cx, d1.promise, null, "s1");
            });
            shielded(r, d2.promise, null, "s2");
        });
        c.dispose(r);
        d1.resolve();
        await settle();
        c.set(s, 1);
        expect(log).toEqual(["k0"]);
        expect(c.peek(k)).toBe(0);
        d2.resolve();
        await settle();
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a LAZY compute the shielded step creates runs once, when the step reads it", async () => {
        const d = deferred();
        const log: string[] = [];
        let value = null;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    const k = cx.compute(() => {
                        log.push("k");
                        return 5;
                    }, void 0, Mode.Lazy);
                    log.push("made");
                    value = cx.get(k);
                });
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        expect(log).toEqual(["made", "k"]);
        expect(value).toBe(5);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("swept nodes are not tracking: those of the held tree, and those its step creates", async () => {
        const d = deferred();
        const s = c.signal(0);
        const nodes = {} as { eff: Effect; k: Compute<number> };
        const seen: { before?: boolean; held?: boolean; born?: boolean[] } = {};
        const r = c.root((r) => {
            nodes.eff = r.effect((cx) => cx.get(s));
            nodes.k = r.compute((cx) => cx.get(s));
            r.spawn((cx) => {
                seen.before = cx.is(TRACKING);
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    seen.held = cx.is(TRACKING);
                    const born = cx.compute((cx2) => cx2.get(s));
                    const task = cx.task(() => Promise.resolve(1));
                    seen.born = [born.is(TRACKING), task.is(TRACKING)];
                });
            });
        });
        c.dispose(r);
        expect([nodes.eff.is(TRACKING), nodes.k.is(TRACKING)]).toEqual([false, false]);
        d.resolve();
        await settle();
        expect(seen).toEqual({ before: true, held: false, born: [false, false] });
    });

    /**
     * The task lives in another root, so its disposal goes ahead while
     * the spawn's disposal waits for the shield. The spawn is still
     * alive, so it is told: its onReject handles the PANIC, the run
     * finishes, and only then does the waiting disposal run its cleanup.
     */
    test("a shielded waiter on a task of another root is rejected, finishes its run, then is disposed", async () => {
        const seen: string[] = [];
        let task!: Task<never>;
        let spawn!: Spawn;
        const taskRoot = c.root((r) => {
            task = r.task((cx) => cx.suspend(new Promise<never>(() => {}), (v) => v));
        });
        const spawnRoot = c.root((r) => {
            spawn = r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => seen.push("cleanup"));
                cx.suspend(task, () => {
                    seen.push("body finished");
                }, (err) => {
                    seen.push("catch: " + (err.error as Error).message);
                    seen.push("body finished");
                });
            });
        });
        await settle();
        c.dispose(spawnRoot);
        expect(spawn.is(Status.Disposed)).toBe(false);
        c.dispose(taskRoot);
        await settle();
        expect(seen).toEqual(["catch: Awaited task was disposed", "body finished", "cleanup"]);
        expect(spawn.is(Status.Disposed)).toBe(true);
    });
});

describe("computes of a held tree", () => {
    /** The shielded step reads `k` twice after the tree was swept. */
    async function heldRead(make: (r: RootContext, s: Signal<number>, count: () => void) => Compute<number>) {
        const s = c.signal(1);
        let release!: () => void;
        let runs = 0;
        const seen: number[] = [];
        let k!: Compute<number>;
        const r = c.root((r) => {
            k = make(r, s, () => runs++);
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(new Promise<void>((res) => (release = res)), () => {
                    seen.push(cx.get(k), cx.get(k));
                });
            });
        });
        return { s, k: () => k, r, seen, runs: () => runs, release: () => release() };
    }

    test("one up to date when swept keeps its value", async () => {
        const h = await heldRead((r, s, count) => r.compute((cx) => {
            count();
            return cx.get(s) * 100;
        }));
        c.peek(h.k());
        c.dispose(h.r);
        c.set(h.s, 3);
        expect(c.peek(h.k())).toBe(100);
        h.release();
        await settle();
        expect(h.seen).toEqual([100, 100]);
        expect(h.runs()).toBe(1);
        expect(() => c.peek(h.k())).toThrow();
    });

    test("one stale when swept computes once when read, on the values then, and keeps that value", async () => {
        const h = await heldRead((r, s, count) => r.compute((cx) => {
            count();
            return cx.get(s) * 100;
        }));
        c.peek(h.k());
        c.set(h.s, 2);
        c.dispose(h.r);
        c.set(h.s, 3);
        h.release();
        await settle();
        expect(h.seen).toEqual([300, 300]);
        expect(h.runs()).toBe(2);
    });

    test("a LAZY compute never read, bound or not, computes once when read", async () => {
        const bound = await heldRead((r, s, count) => r.compute(s, (v) => {
            count();
            return v * 10;
        }, void 0, Mode.Lazy));
        c.dispose(bound.r);
        c.set(bound.s, 2);
        bound.release();
        await settle();
        expect(bound.seen).toEqual([20, 20]);
        expect(bound.runs()).toBe(1);
        expect(bound.k().is(Status.Disposed)).toBe(true);

        const unbound = await heldRead((r, s, count) => r.compute((cx) => {
            count();
            return cx.get(s) + 1;
        }, void 0, Mode.Lazy));
        c.dispose(unbound.r);
        unbound.release();
        await settle();
        expect(unbound.seen).toEqual([2, 2]);
        expect(unbound.runs()).toBe(1);
    });

    test("one that had failed keeps its error until disposed", async () => {
        const d = deferred();
        const s = c.signal(-1);
        const seen: unknown[] = [];
        const r = c.root((r) => {
            const k = r.compute((cx) => {
                const v = cx.get(s);
                return v < 0 ? cx.refuse("neg") : v;
            });
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    seen.push(cx.error(k)!.error);
                    try {
                        cx.get(k);
                    } catch (e) {
                        seen.push("threw:" + e.error);
                    }
                });
            });
        });
        c.dispose(r);
        c.set(s, 1);
        d.resolve();
        await settle();
        expect(seen).toEqual(["neg", "threw:neg"]);
    });

    test("an effect elsewhere reading one keeps its value, and fails once the held tree is torn down", async () => {
        const d = deferred();
        const s = c.signal(1);
        const t = c.signal(0);
        let k!: Compute<number>;
        const log: unknown[] = [];
        const r = c.root((r) => {
            k = r.compute((cx) => cx.get(s) * 10);
            shielded(r, d.promise, null, "s");
        });
        const other = c.root((r) => {
            r.recover(() => log.push("err"));
            r.effect((cx) => {
                cx.get(t);
                log.push(cx.get(k));
            });
        });
        c.dispose(r);
        c.set(s, 2);
        c.set(t, 1);
        expect(log).toEqual([10, 10]);
        d.resolve();
        await settle();
        c.set(t, 2);
        expect(log).toEqual([10, 10, "err"]);
        c.dispose(other);
    });
});

describe("async work in a held tree", () => {
    test("the step waits on a sibling task in flight: its next step gets the task's value", async () => {
        const dt = deferred();
        const ds = deferred();
        const seen: unknown[] = [];
        const r = c.root((r) => {
            const t = r.task((cx) => cx.suspend(dt.promise, (v) => v));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(ds.promise, () => {
                    cx.suspend(t, (v) => {
                        seen.push(v);
                    });
                });
            });
        });
        c.dispose(r);
        ds.resolve();
        await settle();
        dt.resolve(42);
        await settle();
        expect(seen).toEqual([42]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("the step waits on a task it creates, and one created LAZY that never ran: each runs once and settles", async () => {
        const d = deferred();
        const s = c.signal(3);
        let runs = 0;
        const seen: (number | undefined | number)[] = [];
        const r = c.root((r) => {
            const t = r.task((cx) => {
                runs++;
                const v = cx.get(s);
                return cx.suspend(tick(), () => v * 2);
            }, void 0, Mode.Lazy);
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    cx.suspend(t, (a) => {
                        seen.push(a);
                        cx.suspend(t, (b) => {
                            seen.push(b);
                            const born = cx.task((cx2) => {
                                const v = cx2.get(s);
                                return cx2.suspend(tick(), () => v + 1);
                            });
                            cx.suspend(born, (x) => {
                                seen.push(x);
                            });
                        });
                    });
                });
            });
        });
        c.dispose(r);
        c.set(s, 4);
        d.resolve();
        await settle(30);
        expect(seen).toEqual([8, 8, 5]);
        expect(runs).toBe(1);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    /** Regression: refresh() marked the swept task stale, which dropped
     *  its activation in flight, and a swept task never runs again. */
    test("refresh() of a task in flight that the held spawn waits on: its step still gets the value, and the root goes", async () => {
        const d = deferred();
        const log: string[] = [];
        let t!: Task<unknown>;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            t = r.task((cx) => cx.suspend(d.promise, (v) => v));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(t, (v) => {
                    log.push("saved " + v);
                });
            });
        });
        c.dispose(r);
        c.refresh(t);
        d.resolve(5);
        await settle();
        expect(log).toEqual(["saved 5", "root"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("c.loading() and c.error() of a swept task in flight, from the step", async () => {
        const d = deferred();
        const dt = deferred();
        const seen: unknown[] = [];
        const r = c.root((r) => {
            const t = r.task((cx) => cx.suspend(dt.promise, (v) => v));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    seen.push(cx.loading(t), cx.error(t));
                    const after = () => {
                        seen.push(cx.loading(t), cx.error(t) !== null);
                    };
                    cx.suspend(t, after, (e) => {
                        seen.push(e.error);
                        after();
                    });
                });
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        dt.reject("nope");
        await settle();
        expect(seen).toEqual([true, null, "nope", false, true]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a task of a frozen subtree that a node outside waits on does not re-run on its dep's change", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        let k!: Task<number>;
        const r = c.root((r) => {
            k = r.task((cx) => {
                const v = cx.get(s);
                log.push("k" + v);
                return cx.suspend(tick(), () => v);
            });
            shielded(r, d.promise, null, "s");
        });
        const out = c.spawn((cx) => {
            cx.suspend(k, (v) => {
                log.push("got" + v);
            });
        });
        await settle();
        c.dispose(r);
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["k0", "got0"]);
        d.resolve();
        await settle();
        c.dispose(out);
    });

    test("an unshielded spawn in flight under a held root: it is aborted at the teardown, and its next step is dropped", async () => {
        const dA = deferred();
        const dB1 = deferred();
        const dB2 = deferred();
        const log: string[] = [];
        let ctrlB!: AbortController;
        const r = c.root((r) => {
            shielded(r, dA.promise, null, "A");
            r.spawn((cx) => {
                ctrlB = cx.controller();
                cx.cleanup(() => log.push("B-clean"));
                cx.suspend(dB1.promise, () => {
                    log.push("B-step1");
                    cx.suspend(dB2.promise, () => {
                        log.push("B-step2");
                    });
                });
            });
        });
        c.dispose(r);
        dB1.resolve();
        await settle();
        dA.resolve();
        await settle();
        expect(ctrlB.signal.aborted).toBe(true);
        dB2.resolve();
        await settle();
        expect(log.includes("B-step2")).toBe(false);
        expect(log.filter((x) => x === "B-clean").length).toBe(1);
    });

    test("a held callback-suspend spawn that delivers: the tree is torn down in the call to resolve()", () => {
        let res!: (value?: unknown) => void;
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => log.push("spawn"));
                cx.suspend((resolve) => {
                    res = resolve;
                });
            });
        });
        c.dispose(r);
        expect(log).toEqual([]);
        res();
        expect(log).toEqual(["spawn", "root"]);
    });
});

describe("errors in a held tree", () => {
    test("a held spawn that fails in its step: the root's handler gets it, then the teardown runs once", async () => {
        const d = deferred();
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => log.push("root-recover:" + e.error));
            r.cleanup(() => log.push("root-clean"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => log.push("spawn-clean"));
                cx.suspend(d.promise, () => {
                    throw "late";
                });
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        expect(log).toEqual(["root-recover:late", "spawn-clean", "root-clean"]);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a child the step creates that throws in its first run: the root's handler takes it, and the step goes on", async () => {
        const d = deferred();
        const log: string[] = [];
        let a = null;
        const r = c.root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    cx.effect((cx2) => {
                        cx2.cleanup(() => log.push("child-clean"));
                        throw "child-fail";
                    });
                    a = cx.subscribe(cx.signal(0), () => {
                        throw "action-fail";
                    });
                    log.push("goes-on");
                });
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        expect(log).toEqual(["root:child-fail", "child-clean", "root:action-fail", "goes-on"]);
        expect(a!.is(Status.Disposed)).toBe(true);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a teardown error of a held tree goes to the root's own handler", async () => {
        const d = deferred();
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => {
                    throw "cleanup-boom";
                });
                cx.suspend(d.promise, () => {});
            });
        });
        c.dispose(r);
        d.resolve();
        await settle();
        expect(log).toEqual(["root:cleanup-boom"]);
    });

    test("with no handler, a teardown error of a held tree is thrown to whoever called resolve(), and not to a later write", () => {
        let res!: (value?: unknown) => void;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => {
                    throw "cleanup-boom";
                });
                cx.suspend((resolve) => {
                    res = resolve;
                });
            });
        });
        c.dispose(r);
        const err = thrown(() => res());
        expect(err.error).toBe("cleanup-boom");
        const s = c.signal(0);
        const r2 = c.root((r) => {
            r.effect(s, () => {});
        });
        expect(() => c.set(s, 1)).not.toThrow();
        c.dispose(r2);
    });

    test("c.fatal() from a cleanup of a held teardown: resolve()'s caller gets the FATAL, and everything is still torn down once", () => {
        let res!: (value?: unknown) => void;
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root-clean"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => {
                    log.push("sp-clean");
                    r.fatal("in-cleanup");
                });
                cx.suspend((resolve) => {
                    res = resolve;
                });
            });
            r.effect((cx) => {
                cx.cleanup(() => log.push("sib-clean"));
            });
        });
        c.dispose(r);
        expect(isFatal(thrown(() => res()))).toBe(true);
        expect(log.slice().sort()).toEqual(["root-clean", "sib-clean", "sp-clean"]);
        expect(log[log.length - 1]).toBe("root-clean");
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("an effect that fails while a shielded child holds it is disposed once the shield releases", () => {
        let res!: (value?: unknown) => void;
        const log: string[] = [];
        c.root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            r.effect((cx) => {
                cx.cleanup(() => log.push("e-clean"));
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.cleanup(() => log.push("s-clean"));
                    cx2.suspend((resolve) => {
                        res = resolve;
                    });
                });
                throw "fail";
            });
        });
        expect(log).toEqual(["root:fail"]);
        res();
        expect(log).toEqual(["root:fail", "s-clean", "e-clean"]);
    });

    test("an effect that fails while held, then its root is force-disposed: torn down once", () => {
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => log.push("root:" + e.error));
            r.cleanup(() => log.push("r-clean"));
            r.effect((cx) => {
                cx.cleanup(() => log.push("e-clean"));
                cx.spawn((cx2) => {
                    cx2.shield(true);
                    cx2.cleanup(() => log.push("s-clean"));
                    cx2.suspend(() => {});
                });
                throw "fail";
            });
        });
        c.dispose(r, true);
        expect(log).toEqual(["root:fail", "s-clean", "e-clean", "r-clean"]);
    });
});

describe("a held tree disposed from its own step", () => {
    test("the shielded step disposes its root at idle, then reads, creates and writes: the teardown and the write land when its step ends", async () => {
        const d = deferred();
        const s = c.signal(1);
        const out = c.signal(0);
        const log: string[] = [];
        let r;
        const watcher = c.root((r) => {
            r.effect(out, (v) => log.push("out" + v));
        });
        r = c.root((r) => {
            r.cleanup(() => log.push("root-clean"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(d.promise, () => {
                    cx.dispose(r);
                    log.push("read" + cx.get(s));
                    cx.effect((cx2) => log.push("child" + cx2.get(s)));
                    cx.set(out, 1);
                    log.push("end");
                });
            });
        });
        d.resolve();
        await settle();
        c.set(s, 2);
        expect(log).toEqual(["out0", "read1", "child1", "end", "root-clean", "out1"]);
        c.dispose(watcher);
    });

    test("an unshielded step that disposes its own root: the step goes on, its next suspend drops it, then it is torn down", async () => {
        const d = deferred();
        const log: string[] = [];
        let r;
        r = c.root((r) => {
            r.spawn((cx) => {
                cx.cleanup(() => log.push("clean"));
                cx.suspend(d.promise, () => {
                    cx.dispose(r);
                    log.push("after-dispose");
                    cx.suspend(tick(), () => {
                        log.push("never");
                    });
                });
            });
        });
        d.resolve();
        await settle();
        expect(log).toEqual(["after-dispose", "clean"]);
    });

    test("a shielded step that disposes its root: the cleanups' writes reach a reader outside once, after the teardown", async () => {
        const w = c.signal(0);
        const log: string[] = [];
        let r;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(w);
                if (v !== 0) {
                    log.push("outside" + v);
                }
            });
        });
        r = c.root((r) => {
            r.cleanup(() => log.push("root-last"));
            r.cleanup(() => {
                r.set(w, 1);
                log.push("root-write");
            });
            r.spawn((cx) => {
                cx.shield(true);
                cx.cleanup(() => {
                    cx.set(w, 2);
                    log.push("sp-write");
                });
                cx.suspend(tick(), () => {
                    cx.dispose(r);
                });
            });
        });
        await settle();
        expect(log).toEqual(["sp-write", "root-write", "root-last", "outside1"]);
    });

    /** Changed 2026-11-26 (was 2026-11-22, a hold is the node's alone): a
     *  continuation the guard let through locks its owners, as a shield
     *  does, so the root's disposal waits for the step, then tears down
     *  children first. Ported to callbacks (2026-11-28): there is no
     *  guard window, but a step runs to its end before a disposal it
     *  calls takes effect. */
    test("an unshielded step that disposes its root: the disposal waits for the step, as a shield's does", async () => {
        const w = c.signal(0);
        const log: string[] = [];
        let r;
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(w);
                if (v !== 0) {
                    log.push("outside" + v);
                }
            });
        });
        r = c.root((r) => {
            r.cleanup(() => log.push("root-last"));
            r.cleanup(() => {
                r.set(w, 1);
                log.push("root-write");
            });
            r.spawn((cx) => {
                cx.cleanup(() => {
                    cx.set(w, 2);
                    log.push("sp-write");
                });
                cx.suspend(tick(), () => {
                    cx.dispose(r);
                    log.push("step " + r.is(Status.Disposed));
                });
            });
        });
        await settle();
        expect(log).toEqual(["step false", "sp-write", "root-write", "root-last", "outside1"]);
    });
});

describe("c.fatal() ends a held disposal", () => {
    /** Regression: the purge of the row's own waiting disposal dropped it
     *  from the root's list before the fatal teardown reached it. */
    test("a shielded row disposed in the same batch as its tree's c.fatal() is still torn down in full", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let row!: Spawn;
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            row = r.spawn((cx) => {
                cx.controller().signal.addEventListener("abort", () => log.push("abort"));
                cx.finalize(() => log.push("finalize"));
                cx.cleanup(() => log.push("row"));
                cx.shield(true);
                cx.suspend(new Promise(() => {}), () => {});
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("F");
                }
            });
        });
        const err = thrown(() => c.batch(() => {
            c.dispose(row);
            c.set(s, 1);
        }));
        expect(isFatal(err)).toBe(true);
        expect(r.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["abort", "finalize", "row", "root"]);
    });

    /** Regression: a shield a later sibling took in the run that called
     *  c.fatal() held the FATAL teardown until its save ended. */
    test("c.fatal() in a spawn's first step, then a shielding sibling in the same run: the tree goes at once, and the sibling never resumes", async () => {
        const s = c.signal(0);
        const d = deferred();
        const log: string[] = [];
        const r = c.root((r) => {
            r.cleanup(() => log.push("root"));
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.spawn((cx2) => {
                        /** Caught, as an async fn's throw was, so the
                         *  owner's run goes on to the shielding sibling. */
                        try {
                            cx2.fatal("no session");
                        } catch (e) { }
                    });
                    cx.spawn((cx2) => {
                        cx2.cleanup(() => log.push("saver"));
                        cx2.shield(true);
                        cx2.suspend(d.promise, () => {
                            log.push("saved");
                        });
                    });
                }
            });
        });
        expect(isFatal(thrown(() => c.set(s, 1)))).toBe(true);
        expect(r.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["saver", "root"]);
        d.resolve();
        await settle();
        expect(log).toEqual(["saver", "root"]);
    });

    test("a shielded spawn waiting on a task of another root that is disposed is told: its shield ends and the waiting disposal goes on", async () => {
        const d = deferred();
        const log: string[] = [];
        let t!: Task<unknown>;
        const other = c.root((r) => {
            t = r.task((cx) => cx.suspend(d.promise, (v) => v));
        });
        const r = c.root((r) => {
            r.recover((e) => log.push("caught " + (e.error as Error).message));
            r.cleanup(() => log.push("root"));
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(t, () => {
                    log.push("never");
                });
            });
        });
        c.dispose(r);
        c.dispose(other);
        await settle();
        expect(log).toEqual(["caught Awaited task was disposed", "root"]);
    });
});

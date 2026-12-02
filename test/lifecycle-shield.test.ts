import { describe, test, expect, thrown, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { TRACKING } from "#anod-internal";
import type { Compute, Effect, EffectReader, RootContext, Signal, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * A shielded run among its owners: the re-run it holds back is not lost
 * to an owner's check, and a shield never outlives its activation. And
 * a tree disposed from a step of its own. The basics are in
 * shield.test.ts.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};


describe("a shield under owners", () => {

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
                        cx2.shield();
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

    test("a sync child that shields and writes its owner's dep: the owner re-runs once, after the child's run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("O" + v);
                cx.effect((cx2) => {
                    // @ts-expect-error: a sync effect has no run in flight to shield
                    cx2.shield();
                    if (v === 0) {
                        cx2.set(s, 1);
                    }
                    log.push("C" + v);
                });
            });
        });
        expect(log).toEqual(["O0", "C0", "O1", "C1"]);
    });

});

describe("a shield never outlives its activation", () => {
    test("c.shield() outside a run, through a kept context, in a cleanup, a deferred fn or a recover handler, holds nothing", () => {
        const s = c.signal(0);
        const log: (number | string)[] = [];
        let saved!: EffectReader;
        const r = c.root((r) => {
            r.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- pins that a kept context's shield holds nothing
                saved = cx;
                const v = cx.get(s);
                log.push(v);
                // @ts-expect-error: a sync effect has no run in flight to shield
                cx.cleanup(() => cx.shield());
                // @ts-expect-error: a sync effect has no run in flight to shield
                cx.defer(() => cx.shield());
                cx.recover(() => {
                    // @ts-expect-error: a sync effect has no run in flight to shield
                    cx.shield();
                    log.push("rec");
                });
                if (v === 1) {
                    throw "x";
                }
            });
        });
        // @ts-expect-error: a sync effect has no run in flight to shield
        saved.shield();
        c.set(s, 1);
        // @ts-expect-error: a sync effect has no run in flight to shield
        saved.shield();
        c.set(s, 2);
        expect(log).toEqual([0, 1, "rec", 2]);
        c.dispose(r);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a shielded callback suspend that delivers at once, or whose source throws, leaves nothing held", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover((e) => log.push("caught " + e.error));
            r.effect((cx) => {
                log.push("owner" + cx.get(s));
                cx.spawn((cx2) => {
                    cx2.shield();
                    cx2.suspend((resolve) => resolve(1));
                });
                cx.spawn((cx2) => {
                    cx2.shield();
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

describe("a tree disposed from its own step", () => {

    test("a step that disposes its own root: the step goes on, its next suspend drops it, then it is torn down", async () => {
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

    /** A step runs to its end before a disposal it calls takes effect,
     *  then the tree is torn down children first. */
    test("a step that disposes its root: the disposal waits for the step", async () => {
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


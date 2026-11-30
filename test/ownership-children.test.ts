import { describe, test, expect, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Compute, Effect, EffectReader, RootContext, Signal } from "#anod";

/**
 * Children made in runs: which run owns them, when they are replaced, and
 * what an owner's re-run does to the subtree under it. The basic owner and
 * child ordering is in effect.test.js.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};


/** A tiny event source to count listeners. */
function source() {
    const fns: ((v: unknown) => void)[] = [];
    return {
        add(fn: (v: unknown) => void) {
            fns.push(fn);
        },
        remove(fn: (v: unknown) => void) {
            const i = fns.indexOf(fn);
            if (i !== -1) {
                fns.splice(i, 1);
            }
        },
        emit(v: unknown) {
            fns.slice().forEach((fn) => fn(v));
        },
        count() {
            return fns.length;
        }
    };
}

/** More seeds for the randomized test: LIFECYCLE_SEEDS=500 bun test ... */
const SEEDS = Number((typeof process !== "undefined" && process.env.LIFECYCLE_SEEDS) || 40);

describe("children an owner's re-run replaces", () => {
    test("an effect created deeper than any level so far, in the middle of a flush, re-runs on later writes", () => {
        const s = c.signal(0);
        const go = c.signal(false);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                if (!cx.get(go)) {
                    return;
                }
                const chain = (cx: RootContext, d: number): Effect => cx.effect((cx2) => {
                    if (d < 12) {
                        chain(cx2, d + 1);
                    } else {
                        log.push("deep" + cx2.get(s));
                    }
                });
                chain(cx, 0);
            });
        });
        c.set(go, true);
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["deep0", "deep1", "deep2"]);
        c.dispose(r);
    });

    test("an EAGER compute owned by a re-running effect never runs after its disposal", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const gen = cx.get(s);
                cx.compute((cx2) => {
                    log.push("k" + gen + ":" + cx2.get(s));
                    cx2.cleanup(() => log.push("clean" + gen));
                }, void 0, Mode.Eager);
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log.slice(log.lastIndexOf("clean0") + 1).some((x) => x.startsWith("k0"))).toBe(false);
        expect(log.slice(log.lastIndexOf("clean1") + 1).some((x) => x.startsWith("k1"))).toBe(false);
        /** Its own re-run first (the compute phase comes before the owner's level), then the disposal. */
        expect(log.filter((x) => x === "clean0").length).toBe(2);
        c.dispose(r);
        expect(log.filter((x) => x === "clean2").length).toBe(1);
    });

    test("an owner's re-run builds a fresh STABLE child, which tracks what its first run reads", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const which = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const w = cx.get(which);
                cx.effect((cx2) => {
                    log.push(w === 0 ? "a" + cx2.get(a) : "b" + cx2.get(b));
                }, Mode.Stable);
            });
        });
        c.set(which, 1);
        c.set(a, 1);
        c.set(b, 1);
        expect(log).toEqual(["a0", "b0", "b1"]);
        c.dispose(r);
    });

    test("a LAZY bound child is replaced by each owner re-run before its dep changes: it never runs", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                cx.effect(t, (v) => log.push("child" + v), Mode.Lazy);
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual([]);
        c.set(t, 1);
        expect(log).toEqual(["child1"]);
        c.dispose(r);
    });

    test("a subscription under an owner that re-runs in the same batch: only the new subscription runs", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.subscribe(t, (tv) => log.push("a" + v + ":" + tv));
            });
        });
        c.batch(() => {
            c.set(s, 1);
            c.set(t, 1);
        });
        expect(log).toEqual(["a0:0", "a1:1"]);
        c.dispose(r);
    });

    test("a child that writes its owner's dep in its first run: the owner re-runs once, the old child is gone", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("O" + v);
                cx.effect((cx2) => {
                    log.push("C" + v);
                    cx2.cleanup(() => log.push("cleanC" + v));
                    if (v === 0) {
                        cx2.set(s, 1);
                    }
                });
            });
        });
        expect(log).toEqual(["O0", "C0", "cleanC0", "O1", "C1"]);
        c.dispose(r);
    });

    test("an effect that creates children, then throws: its handler runs after the failed run's teardown starts, and its children go once", () => {
        const s = c.signal(0);
        const kid = c.signal(0);
        const log: string[] = [];
        let kidRuns = 0;
        let e!: Effect;
        const r = c.root((r) => {
            r.recover((err) => log.push("root:" + err.error));
            e = r.effect((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("e-cl" + v));
                cx.effect((cx2) => {
                    cx2.get(kid);
                    kidRuns++;
                    cx2.cleanup(() => log.push("kid-cl" + v));
                });
                if (v === 1) {
                    throw "boom";
                }
            });
        });
        c.set(s, 1);
        expect(e.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["kid-cl0", "e-cl0", "root:boom", "kid-cl1", "e-cl1"]);
        const k = kidRuns;
        c.set(kid, 1);
        c.set(s, 2);
        expect(kidRuns).toBe(k);
        c.dispose(r);
        expect(log.length).toBe(5);
    });

    test("a child failing in its first run, handled by the root: the owner's run goes on", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.recover(() => log.push("root-handled"));
            r.effect((cx) => {
                const v = cx.get(s);
                cx.effect(() => {
                    throw new Error("first");
                });
                log.push("after-child" + v);
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["root-handled", "after-child0", "root-handled", "after-child1"]);
        c.dispose(r);
    });

    test("a child a spawn creates in its step goes with the spawn's re-run, before the spawn's cleanup", async () => {
        const s = c.signal(0);
        const log: string[] = [];
        const r = c.root((r) => {
            r.spawn((cx) => {
                const v = cx.get(s);
                cx.cleanup(() => log.push("sp-clean" + v));
                cx.suspend(tick(), () => {
                    cx.effect((cx2) => {
                        log.push("child" + v);
                        cx2.cleanup(() => log.push("child-clean" + v));
                    });
                });
            });
        });
        await settle();
        c.set(s, 1);
        await settle();
        expect(log).toEqual(["child0", "child-clean0", "sp-clean0", "child1"]);
        c.dispose(r);
        expect(log).toEqual(["child0", "child-clean0", "sp-clean0", "child1", "child-clean1", "sp-clean1"]);
    });

    /** Creating the chain recurses through the user's fns; Node's stack
     *  fits a few hundred levels of that. Its teardown does not recurse. */
    test("a 400-deep chain of nested effects re-runs and disposes without overflowing", () => {
        const s = c.signal(0);
        let cleans = 0;
        let runs = 0;
        const build = (cx: RootContext, d: number) => {
            cx.effect((cx2) => {
                cx2.get(s);
                runs++;
                cx2.cleanup(() => cleans++);
                if (d < 400) {
                    build(cx2, d + 1);
                }
            });
        };
        const r = c.root((r) => build(r, 1));
        c.set(s, 1);
        expect(runs).toBe(800);
        c.dispose(r);
        expect(cleans).toBe(800);
    });
});

describe("which run owns a child made outside the run's body", () => {
    test("a child created in an effect's own recover handler belongs to the failed run, and goes with the next re-run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                cx.recover(() => {
                    cx.effect((cx2) => {
                        log.push("hchild" + v);
                        cx2.cleanup(() => log.push("hclean" + v));
                    });
                });
                log.push("run" + v);
                if (v === 1) {
                    throw "x";
                }
            });
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(log).toEqual(["run0", "run1", "hchild1", "hclean1", "run2"]);
    });

    test("a live effect's kept context: a late cleanup and a late child both go with the next re-run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let keep!: EffectReader;
        c.root((r) => {
            r.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- what a live effect's kept context does
                keep = cx;
                log.push("run" + cx.get(s));
            });
        });
        keep.cleanup(() => log.push("late-clean"));
        // oxlint-disable-next-line anod/no-deferred-creation -- what a live effect's kept context does
        keep.effect((cx) => {
            log.push("late-child");
            cx.cleanup(() => log.push("late-child-clean"));
        });
        c.set(s, 1);
        expect(log).toEqual(["run0", "late-child", "late-child-clean", "late-clean", "run1"]);
    });

    test("a child created through a queued sibling's kept context mid-pass runs at creation, then goes with that sibling's re-run", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let keepB!: EffectReader;
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    // oxlint-disable-next-line anod/no-outer-context -- what a live effect's kept context does
                    keepB.effect((cx2) => {
                        log.push("child");
                        cx2.cleanup(() => log.push("child-clean"));
                    });
                }
            });
            r.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- what a live effect's kept context does
                keepB = cx;
                log.push("b" + cx.get(s));
            });
        });
        c.set(s, 1);
        expect(log).toEqual(["b0", "child", "child-clean", "b1"]);
    });
});

describe("lists of item effects", () => {
    test("a list effect that re-creates one effect per item: the old items go last-first, then the new ones run", () => {
        const items = c.signal([1, 2, 3]);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                for (const it of cx.get(items)) {
                    cx.effect((cx2) => {
                        log.push("run" + it);
                        cx2.cleanup(() => log.push("clean" + it));
                    });
                }
            });
        });
        log.length = 0;
        c.set(items, [2, 3, 4]);
        expect(log).toEqual(["clean3", "clean2", "clean1", "run2", "run3", "run4"]);
        log.length = 0;
        c.set(items, [] as number[]);
        expect(log).toEqual(["clean4", "clean3", "clean2"]);
    });

    test("items that add a listener in their run: the listener count follows the list, and is zero after unmount", () => {
        const items = c.signal([1, 2, 3]);
        const src = source();
        const seen: string[] = [];
        const app = c.root((r) => {
            r.effect((cx) => {
                for (const it of cx.get(items)) {
                    cx.effect((cx2) => {
                        const fn = (v: unknown) => seen.push(it + ":" + v);
                        src.add(fn);
                        cx2.cleanup(() => src.remove(fn));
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
        c.dispose(app);
        expect(src.count()).toBe(0);
    });

    test("item effects owning a compute and an effect: one write updates each item once, a re-render disposes all", () => {
        const items = c.signal([1, 2]);
        const factor = c.signal(10);
        const out: Record<number, number> = {};
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                for (const it of cx.get(items)) {
                    cx.effect((cx2) => {
                        const scaled = cx2.compute((cx3) => it * cx3.get(factor));
                        cx2.effect((cx3) => {
                            out[it] = cx3.get(scaled);
                            cx3.cleanup(() => log.push("action" + it));
                        });
                        cx2.cleanup(() => log.push("item" + it));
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

    test("a keyed list whose rows the root owns: removed keys are disposed once, kept ones never re-created", () => {
        const keys = c.signal(["a", "b", "c"]);
        const log: string[] = [];
        const rows = new Map();
        const app = c.root((r) => {
            r.effect((cx) => {
                const next = cx.get(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        cx.dispose(row);
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        rows.set(k, r.effect((cx2) => {
                            log.push("mount " + k);
                            cx2.cleanup(() => log.push("unmount " + k));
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
        c.dispose(app);
        expect(log).toEqual(["unmount d"]);
    });

    test("rows as roots disposed from the list's run and from its cleanup: each row's cleanup runs once", () => {
        const keys = c.signal([1, 2, 3]);
        const beat = c.signal(0);
        const log: string[] = [];
        const app = c.root((r) => {
            const rows = new Map();
            r.cleanup(() => {
                for (const row of rows.values()) {
                    r.dispose(row);
                }
            });
            r.effect((cx) => {
                const next = cx.get(keys);
                for (const [k, row] of rows) {
                    if (!next.includes(k)) {
                        cx.dispose(row);
                        rows.delete(k);
                    }
                }
                for (const k of next) {
                    if (!rows.has(k)) {
                        rows.set(k, cx.root((r2) => {
                            r2.effect((cx2) => {
                                log.push("run" + k + ":" + cx2.get(beat));
                                cx2.cleanup(() => log.push("clean" + k));
                            });
                        }));
                    }
                }
            });
        });
        c.set(keys, [2, 4]);
        expect(log).toEqual(["run1:0", "run2:0", "run3:0", "run4:0", "clean1", "clean3"]);
        log.length = 0;
        c.set(beat, 1);
        expect(log.sort()).toEqual(["clean2", "clean4", "run2:1", "run4:1"]);
        log.length = 0;
        c.dispose(app);
        expect(log.sort()).toEqual(["clean2", "clean4"]);
        log.length = 0;
        c.set(beat, 2);
        expect(log).toEqual([]);
    });

    test("a row that disposed itself under an owner that re-renders is torn down once, not again with the owner", () => {
        const items = c.signal([1, 2]);
        const kill = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                for (const it of cx.get(items)) {
                    cx.effect((cx2) => {
                        if (cx2.get(kill) === it) {
                            cx2.dispose();
                        }
                        cx2.cleanup(() => log.push("clean" + it));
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

    test("an error boundary: the failing child goes, the boundary re-renders a fallback, and recovers on reset", () => {
        const s = c.signal(0);
        const failed = c.signal(false);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.recover((e) => {
                    log.push("caught " + e.error);
                    cx.set(failed, true);
                });
                if (cx.get(failed)) {
                    log.push("fallback");
                    cx.cleanup(() => log.push("leave fallback"));
                    return;
                }
                cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("leave ok"));
                });
                cx.effect((cx2) => {
                    cx2.cleanup(() => log.push("leave bad"));
                    if (cx2.get(s) === 1) {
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

    test("a row's fetch lands in the same tick as a list re-render: the row finishes its step, then goes with its child, once each", async () => {
        const items = c.signal([1]);
        const d = deferred();
        const e = deferred();
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                for (const it of cx.get(items)) {
                    cx.spawn((cx2) => {
                        cx2.cleanup(() => log.push("row" + it));
                        cx2.suspend(d.promise, () => {
                            cx2.effect((cx3) => cx3.cleanup(() => log.push("child" + it)));
                            log.push("mounted" + it);
                        });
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

    test("a bound list effect with bound effect rows: rows follow the list, each row's cleanup once, nothing runs after unmount", () => {
        const items = c.signal(["a", "b"]);
        const color = c.signal("red");
        const out: string[] = [];
        const log: string[] = [];
        const app = c.root((r) => {
            r.effect(items, (list, cx) => {
                list.forEach((it, i) => {
                    cx.effect(color, (col, cx2) => {
                        out[i] = it + ":" + col;
                        cx2.cleanup(() => log.push("clean " + it + ":" + col));
                    });
                });
            });
        });
        c.set(color, "blue");
        expect(out).toEqual(["a:blue", "b:blue"]);
        c.set(items, ["c"]);
        expect(log).toEqual(["clean a:red", "clean b:red", "clean b:blue", "clean a:blue"]);
        log.length = 0;
        c.dispose(app);
        expect(log).toEqual(["clean c:blue"]);
        c.set(color, "green");
        expect(out[0]).toBe("c:blue");
    });
});

describe("randomized owned trees", () => {
    function rng(seed: number) {
        let x = seed >>> 0 || 1;
        return () => {
            x ^= x << 13;
            x >>>= 0;
            x ^= x >>> 17;
            x ^= x << 5;
            x >>>= 0;
            return x / 4294967296;
        };
    }

    /**
     * Effects three levels deep, each owning a compute read by its
     * children, some STABLE, some computes EAGER, with children shown or
     * hidden by a signal. After every batch of writes, no child saw its
     * owner's compute out of step with the signals, every live effect ends
     * on the current value, and on dispose every cleanup ran once.
     */
    test("children see their owner's compute and the signals consistently, and every cleanup runs once (" + SEEDS + " seeds)", () => {
        for (let seed = 1; seed <= SEEDS; seed++) {
            const rand = rng(seed * 15485863);
            const NS = 4;
            const sigs: Signal<number>[] = [];
            for (let i = 0; i < NS; i++) {
                sigs.push(c.signal(0));
            }
            interface Info { read: number; cond: number; kids: number; copt: number; eopt: number | undefined; last: number | null; e?: Effect }
            const infos: Info[] = [];
            let violation: string | null = null;
            let registered = 0;
            let ran = 0;

            const makeEffect = (cx: RootContext, depth: number, parentComp: Compute<number> | null, parentRead: number | null) => {
                const info: Info = {
                    read: Math.floor(rand() * NS),
                    cond: Math.floor(rand() * NS),
                    kids: depth < 3 ? 1 + Math.floor(rand() * 2) : 0,
                    copt: [0, 0, 0, Mode.Eager][Math.floor(rand() * 4)],
                    eopt: rand() < 0.3 ? Mode.Stable : void 0,
                    last: null
                };
                info.e = cx.effect((cx2) => {
                    const v = cx2.get(sigs[info.read]);
                    const pv = parentComp ? cx2.get(parentComp) : 0;
                    const want = parentRead === null ? 0 : c.peek(sigs[parentRead]) + 1;
                    if (pv !== want && violation === null) {
                        violation = "seed " + seed + ": parent compute " + pv + " vs " + want;
                    }
                    info.last = v;
                    registered++;
                    cx2.cleanup(() => ran++);
                    const comp = cx2.compute((cx3) => cx3.get(sigs[info.read]) + 1, void 0, info.copt);
                    if (cx2.get(sigs[info.cond]) % 2 === 0) {
                        for (let k = 0; k < info.kids; k++) {
                            makeEffect(cx2, depth + 1, comp, info.read);
                        }
                    }
                }, info.eopt);
                infos.push(info);
            };

            const r = c.root((r) => {
                for (let i = 0; i < 3; i++) {
                    makeEffect(r, 0, null, null);
                }
            });
            for (let step = 0; step < 40; step++) {
                const nw = 1 + Math.floor(rand() * 3);
                c.batch(() => {
                    for (let w = 0; w < nw; w++) {
                        c.set(sigs[Math.floor(rand() * NS)], Math.floor(rand() * 4));
                    }
                });
                expect(violation).toBe(null);
                for (const info of infos) {
                    if (!info.e!.is(Status.Disposed)) {
                        expect(info.last).toBe(c.peek(sigs[info.read]));
                    }
                }
            }
            c.dispose(r);
            expect(ran).toBe(registered);
        }
    });
});

/**
 * The links a sweep leaves. A disposal that waits on a shield sweeps its
 * subtree at once: every node is unlinked from what it read, and unlinked
 * again by nothing at the teardown. These tests read engine fields and
 * flag bits, so they run against the source only.
 */
import { c } from "#anod";
import { describe, describeSrc, test, expect } from "#test-runner";
import type { Compute, Effect, Root, RootContext, Signal, Spawn, Task } from "#anod";
import type { NodeFields, ReceiverFields, Sender, SenderFields } from "#anod-internal";

/** A node the scenario made, named by reg(). */
type Named = NodeFields & { __name?: string };
/** Flag bits come from the internal entry. */
import {
  FLAG_DISPOSING,
  FLAG_DISPOSED,
  FLAG_BOUND,
  FLAG_TRACKING,
  FLAG_SETUP,
  FLAG_STALE,
  FLAG_PENDING,
  FLAG_ASYNC,
  Mode
} from "#anod-internal";

const tick = () => Promise.resolve();
const settle = async (n = 8) => {
    for (let i = 0; i < n; i++) {
        await tick();
    }
};

function rng(seed: number) {
    let x = seed >>> 0 || 1;
    return () => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return (x >>> 0) / 4294967296;
    };
}

const GONE = FLAG_DISPOSING | FLAG_DISPOSED;

/**
 * The link invariants of the graph, at rest:
 *
 * - A swept or disposed receiver holds no links: no _deps, no _dep1 but
 *   the dep a swept bound node reads, and it is not tracking.
 * - A swept effect or subscription is not stale: nothing would ever run it.
   A swept compute may be stale, but never pending.
 * - Every link is two-way: a live receiver's dep lists it at the slot
 *   the receiver records, and a sender lists only live receivers that
 *   record it back.
 *
 * Returns the violations, described, so a failure names the node.
 */
function violations(nodes: object[]) {
    const out: string[] = [];
    const name = (n: object) => (n as Named).__name ?? "?";
    for (const node of nodes) {
        const f = (node as Named)._flag;
        /** A receiver has _dep1, a sender _sub1: a compute has both. */
        if ((node as Partial<ReceiverFields>)._dep1 !== void 0) {
            const n = node as ReceiverFields;
            if (f & GONE) {
                if (n._deps !== null) {
                    out.push(`${name(n)}: gone but has _deps`);
                }
                if (n._dep1 !== null && !((f & (FLAG_DISPOSING | FLAG_BOUND)) === (FLAG_DISPOSING | FLAG_BOUND))) {
                    out.push(`${name(n)}: gone but has _dep1`);
                }
                if (f & (FLAG_TRACKING | FLAG_SETUP)) {
                    out.push(`${name(n)}: gone but tracking`);
                }
                /** A swept compute may be stale: a read runs it once. */
                if (f & FLAG_DISPOSING && f & FLAG_PENDING || (f & FLAG_DISPOSING && f & FLAG_STALE && (node as Partial<SenderFields>)._sub1 === void 0)) {
                    out.push(`${name(n)}: swept but stale`);
                }
            } else {
                const dep = n._dep1;
                if (dep !== null && !(dep._flag & FLAG_DISPOSED)) {
                    const slot = n._dep1slot;
                    const ok = slot === -1 ? dep._sub1 === n : dep._subs !== null && dep._subs[slot] === n && dep._subs[slot + 1] === -1;
                    if (!ok) {
                        out.push(`${name(n)}: _dep1 ${name(dep)} does not list it at ${slot}`);
                    }
                }
                const deps = n._deps;
                if (deps !== null) {
                    for (let i = 0; i < deps.length; i += 2) {
                        const s = deps[i] as SenderFields;
                        const slot = deps[i + 1] as number;
                        if (s._flag & FLAG_DISPOSED) {
                            continue;
                        }
                        const ok = slot === -1 ? s._sub1 === n : s._subs !== null && s._subs[slot] === n && s._subs[slot + 1] === i;
                        if (!ok) {
                            out.push(`${name(n)}: dep ${name(s)} does not list it at ${slot}`);
                        }
                    }
                }
            }
        }
        if ((node as Partial<SenderFields>)._sub1 !== void 0 && !(f & FLAG_DISPOSED)) {
            const n = node as SenderFields;
            const backs = (r: ReceiverFields, depslot: number) => {
                if (depslot === -1) {
                    return r._dep1 === n;
                }
                return r._deps !== null && r._deps[depslot] === n;
            };
            const s1 = n._sub1;
            if (s1 !== null) {
                const deps1 = s1._deps;
                if (s1._flag & GONE) {
                    out.push(`${name(n)}: lists gone ${name(s1)} in _sub1`);
                } else if (!(s1._dep1 === n && s1._dep1slot === -1) && !(deps1 !== null && deps1.some((d, i) => i % 2 === 0 && d === n && deps1[i + 1] === -1))) {
                    out.push(`${name(n)}: _sub1 ${name(s1)} does not record it`);
                }
            }
            const subs = n._subs;
            if (subs !== null) {
                for (let i = 0; i < subs.length; i += 2) {
                    const r = subs[i] as ReceiverFields;
                    if (r._flag & GONE) {
                        out.push(`${name(n)}: lists gone ${name(r)}`);
                    } else if (!backs(r, subs[i + 1] as number)) {
                        out.push(`${name(n)}: sub ${name(r)} does not record it`);
                    }
                }
            }
        }
    }
    return out;
}

/**
 * A seeded random tree of computes, tasks, effects, spawns and subscriptions,
 * bound and unbound, stable or not, over a few signals. Tasks take a
 * soft shield. Spawns shield their activation and read again in
 * their step, so a
 * held disposal sweeps nodes with activations in flight. A second root
 * reads computes of the first, from outside it. Steps write signals,
 * resolve promises, pull computes, and dispose owners, with and without
 * force; each ends at rest, and the invariants are checked there.
 */
async function scenario(seed: number) {
    const rand = rng(seed);
    const pick = <T,>(list: T[]) => list[Math.floor(rand() * list.length)];
    const nodes: object[] = [];
    const owners: (Root | Effect | Spawn)[] = [];
    const computes: (Compute<number> | Task<number>)[] = [];
    const pending: (() => void)[] = [];
    let id = 0;
    const reg = <T extends object>(n: T, kind: string): T => {
        (n as Named).__name = `${kind}${id++}`;
        nodes.push(n);
        return n;
    };
    const signals: Signal<number>[] = [0, 1, 2, 3].map((i) => reg(c.signal(i), "s"));
    const senders = () => ([] as Sender<number>[]).concat(signals, computes.filter((k) => !(k._flag & FLAG_DISPOSED)));
    const wait = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => (resolve = r));
        pending.push(resolve);
        return promise;
    };
    const opt = () => (rand() < 0.3 ? Mode.Stable : void 0);

    function build(cx: RootContext, depth: number) {
        const count = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < count; i++) {
            const kind = Math.floor(rand() * 9);
            const a = pick(senders());
            const b = pick(senders());
            if (kind === 0) {
                computes.push(reg(cx.compute((c) => c.get(a) + c.get(b), void 0, opt()! | (rand() < 0.2 ? Mode.Eager : void 0)!), "k"));
            } else if (kind === 1) {
                computes.push(reg(cx.compute(a, (v) => v + 1), "kb"));
            } else if (kind === 2) {
                computes.push(reg(cx.task<number>((c) => {
                    const v = c.get(a);
                    const k = c.get(b);
                    c.shield();
                    c.suspend(wait(), () => v + k + c.get(a));
                }, 0, opt()), "t"));
            } else if (kind === 3 && depth < 2) {
                owners.push(reg(cx.effect((c) => {
                    c.get(a);
                    if (rand() < 0.5) {
                        c.get(b);
                    }
                    build(c, depth + 1);
                }, opt()), "e"));
            } else if (kind === 4 && depth < 2) {
                owners.push(reg(cx.effect(a, (v, c) => {
                    build(c, depth + 1);
                }), "eb"));
            } else if (kind === 5) {
                /** A task is the async kind of compute. */
                const tasks = computes.filter((k): k is Task<number> => (k._flag & FLAG_ASYNC) !== 0 && !(k._flag & FLAG_DISPOSED));
                const task = tasks.length > 0 && rand() < 0.5 ? pick(tasks) : null;
                const late = rand() < 0.5;
                owners.push(reg(cx.spawn((c) => {
                    c.get(a);
                    c.shield(true);
                    const k = c.get(b);
                    const step = () => {
                        c.get(pick(senders()));
                        /** Children made by the step: in a held
                         *  subtree, they are born swept. */
                        if (late) {
                            build(c, Math.min(depth + 1, 1));
                        }
                        return k;
                    };
                    if (task !== null) {
                        c.suspend(task, step);
                    } else {
                        c.suspend(wait(), step);
                    }
                }, opt()), "sp"));
            } else if (kind === 6) {
                reg(cx.effect((c) => {
                    c.get(a);
                    c.get(b);
                }, opt()), "a");
            } else if (kind === 7) {
                reg(cx.subscribe(a, () => {}), "ab");
            } else {
                computes.push(reg(cx.task<number, number>(a, (v, c) => {
                    c.suspend(wait(), () => v);
                }), "tb"));
            }
        }
    }

    const r0 = reg(c.root((c) => {
        c.recover(() => {});
        build(c, 0);
    }), "r");
    owners.push(r0);
    const r1 = reg(c.root((c) => {
        c.recover(() => {});
        for (let i = 0; i < 3; i++) {
            const k = pick(senders());
            reg(c.effect((c) => {
                c.get(k);
            }), "out");
        }
    }), "r");
    owners.push(r1);
    /** Readers from outside, made later: each pair in a root of its
     *  own that recovers their errors, as r1 does; disposed at the end. */
    const outs: Root[] = [];

    const log: string[] = [];
    const check = (step: string) => {
        const v = violations(nodes);
        if (v.length > 0) {
            log.push(`seed ${seed} step ${step}: ${v.slice(0, 4).join("; ")}`);
        }
    };
    check("build");
    for (let step = 0; step < 40 && log.length === 0; step++) {
        const action = Math.floor(rand() * 9);
        try {
            if (action === 0 || action === 1) {
                const s = pick(signals);
                c.set(s, c.peek(s) + 1);
            } else if (action === 2) {
                if (pending.length > 0) {
                    pending.splice(Math.floor(rand() * pending.length), 1)[0]();
                }
            } else if (action === 3) {
                const k = pick(computes);
                if (k !== void 0 && !(k._flag & FLAG_DISPOSED)) {
                    c.peek(k);
                }
            } else if (action === 6 || action === 7) {
                /** A new reader from outside: it links to senders that
                 *  swept nodes were unlinked from. */
                if (!(r1._flag & FLAG_DISPOSED)) {
                    const k = pick(senders());
                    outs.push(reg(c.root((rc) => {
                        rc.recover(() => {});
                        reg(rc.effect(k, () => {}), "out");
                        reg(rc.effect((c) => {
                            c.get(k);
                        }), "out");
                    }), "r"));
                }
            } else {
                const o = pick(owners);
                if (!(o._flag & FLAG_DISPOSED)) {
                    c.dispose(o, action >= 5 && rand() < 0.3);
                }
            }
        } catch {
            /** A defect or a Fatal thrown to the step: the graph must
             *  still be consistent. */
        }
        await settle();
        check(`${step} (${action})`);
    }
    /** Drain what is still in flight, then tear everything down. */
    while (pending.length > 0 && log.length === 0) {
        pending.shift()!();
        await settle();
        check("drain");
    }
    /** The outside root lives on past the first one's teardown, so a
     *  teardown that unlinks a swept node again corrupts its links. */
    c.dispose(r0, true);
    await settle();
    check("end r0");
    c.dispose(r1, true);
    for (const out of outs) {
        c.dispose(out);
    }
    await settle();
    check("end");
    return log;
}

describeSrc("randomized: sweeps leave no links behind", () => {
    test("swept and disposed nodes hold no links, and every link is two-way (seeds 1-500)", async () => {
        const failures: string[] = [];
        for (let seed = 1; seed <= 500 && failures.length < 3; seed++) {
            failures.push(...(await scenario(seed)));
        }
        expect(failures).toEqual([]);
    });
});

describeSrc("a swept node is unlinked exactly once", () => {
    test("a swept bound compute's teardown leaves the reader that took its slot linked", async () => {
        const s = c.signal(0);
        let release!: () => void;
        let k!: Compute<number>;
        const r = c.root((c) => {
            k = c.compute(s, (v) => v);
            c.spawn((c) => {
                c.shield(true);
                c.suspend(new Promise<void>((res) => (release = res)), () => { });
            });
        });
        expect(s._sub1).toBe(k);
        c.dispose(r);
        expect(k._flag & FLAG_DISPOSING).toBeTruthy();
        expect(s._sub1).toBe(null);
        const seen: (number | string)[] = [];
        c.root((c) => {
            c.effect(s, (v) => {
                seen.push(v);
            });
            c.effect((c) => {
                seen.push(`u${c.get(s)}`);
            });
        });
        release();
        await settle();
        expect(k._flag & FLAG_DISPOSED).toBeTruthy();
        expect(violations([s])).toEqual([]);
        c.set(s, 1);
        expect(seen).toEqual([0, "u0", 1, "u1"]);
    });

    test("a node made in a swept subtree is born swept: linked to nothing, it reads its dep", async () => {
        const s = c.signal(1);
        let release!: () => void;
        const seen: number[] = [];
        const made: (Compute<number> | Effect)[] = [];
        const r = c.root((c) => {
            c.spawn((c) => {
                c.shield(true);
                c.suspend(new Promise<void>((res) => (release = res)), () => {
                    made.push(c.compute(s, (v) => v * 10));
                    made.push(c.effect(s, (v) => {
                        seen.push(v);
                    }));
                    made.push(c.compute((c) => c.get(s) + 1));
                });
            });
        });
        c.dispose(r);
        release();
        await settle();
        expect(seen).toEqual([1]);
        expect(made.map((n) => n._flag & FLAG_DISPOSED ? "gone" : "live")).toEqual(["gone", "gone", "gone"]);
        expect(s._sub1).toBe(null);
        expect(s._subs === null || s._subs.length === 0).toBe(true);
    });
});

describe("an eager compute swept after it was queued", () => {
    test("does not run in the flush that sweeps it", async () => {
        let resolveT!: (value: number) => void;
        const log: unknown[] = [];
        let inner!: Effect;
        c.root((r) => {
            const t = r.task((c) => c.suspend(new Promise<number>((res) => (resolveT = res))));
            inner = r.effect((c) => {
                /** A hard shield holds the disposal: the subtree is swept. */
                c.spawn((c) => {
                    c.shield(true);
                    c.suspend(new Promise(() => {}));
                });
                c.compute((c) => {
                    log.push(c.loading(t) ? "loading" : c.get(t));
                }, void 0, Mode.Eager);
            });
            /** Resumed after t's settle queued the compute. */
            r.spawn((c) => {
                c.suspend(t, () => {
                    c.dispose(inner);
                });
            });
        });
        await settle();
        resolveT(7);
        await settle();
        expect(log).toEqual(["loading"]);
    });
});

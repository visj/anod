import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute, Root } from "#anod";
import { flush, Defect } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick).then(tick);

describe("throw mid-drain: engine state afterwards", () => {
    /**
     * Expected: the committed write to `a` still re-runs its effect in the
     * failed flush (README: effects "are always push-based"), and after the
     * batch throws, writing `a` again re-runs it.
     * Actual: the effect never runs again (runs stays 1).
     * Root cause: assign(a) notified the effect (FLAG_STALE, queued in
     * RECEIVERS), then b's updater threw inside the drain loop
     * (src/internal.js:4295). flush's finally (src/internal.js:4359-4366)
     * zeroes RECEIVER_COUNT without clearing FLAG_STALE on the dropped
     * effect, so notify() (src/internal.js:3379) skips it from now on.
     */
    test("an updater that throws mid-drain does not leave an earlier-notified effect permanently stale", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        let runs = 0;
        const r = c.root((r) => {
            r.effect(a, () => { runs++; });
        });
        expect(() => {
            c.batch(() => {
                c.set(a, 1);
                c.set(b, () => { throw new Error("updater"); });
            });
        }).toThrow();
        expect(runs).toBe(2);
        c.set(a, 2);
        expect(runs).toBe(3);
        c.dispose(r);
    });

    /**
     * Expected: the write to `c2`, queued behind the throwing updater,
     * applies (as earlier writes in the same batch do: `a` became 1).
     * Actual: c2 stays 0 for good. The write is neither applied nor kept queued.
     * Root cause: the drain loop aborts at the throwing updater
     * (src/internal.js:4295) and the finally sets SENDER_COUNT = 0
     * (src/internal.js:4361-4366), discarding the rest of the queue.
     */
    test("an updater that throws mid-drain does not silently drop queued writes to other signals", async () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const c2 = c.signal(0);
        expect(() => {
            c.batch(() => {
                c.set(a, 1);
                c.set(b, () => { throw new Error("updater"); });
                c.set(c2, 5);
            });
        }).toThrow();
        expect(c.peek(a)).toBe(1);
        await settle();
        /** Changed 2026-11-23 (snapshot): an updater runs at the call, so it
         *  throws inside the batch's fn, which stops before it writes c2. */
        expect(c.peek(c2)).toBe(0);
        expect(c.peek(b)).toBe(0);
    });

    /**
     * Expected: once the queue is gone, a batched set(currentValue) returns
     * false (nothing queued, value unchanged, see set-return.test.js).
     * Actual: returns true. FLAG_SCHEDULED is still set although nothing is queued.
     * Root cause: the per-sender FLAG_SCHEDULED clear loop
     * (src/internal.js:4299-4302) is skipped when the drain throws, and on
     * a "Runaway cycle" break, and the finally only zeroes the counters
     * (src/internal.js:4361-4366). SENDERS/PAYLOADS also keep references.
     */
    test("aborted drains leave no phantom queued-write marker on senders", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        expect(() => {
            c.batch(() => {
                c.set(a, () => { throw new Error("updater"); });
                c.set(b, 1);
            });
        }).toThrow();
        /** Changed 2026-11-23 (snapshot): c.set() returns nothing. A
         *  phantom marker would now lose the next queued write, which goes
         *  to _pending without a queue entry: the write must land. */
        c.batch(() => { c.set(a, 7); });
        expect(c.peek(a)).toBe(7);

        const s = c.signal(0);
        const r = c.root((r) => {
            r.effect(s, (v, c) => { if (v > 0) c.set(s, v + 1); });
        });
        expect(() => c.set(s, 1)).toThrow();
        c.dispose(r);
        c.batch(() => { c.set(s, 100); });
        expect(c.peek(s)).toBe(100);
    });

    /**
     * Expected: the plain effect queued behind a scoped sibling that threw
     * unrecovered still runs in that flush, as siblings in the same queue
     * do (README: effects "are always push-based"), and runs again on the
     * next write.
     * Actual: it never runs again (e2 stays 1).
     * Root cause: once `thrown` is set, the later queue phases are skipped
     * (src/internal.js:4324, 4336). Their counts are reset, but the skipped
     * effects keep FLAG_STALE, so notify() never enqueues them again.
     */
    test("an unrecovered effect error does not leave sibling effects in later queues permanently stale", () => {
        const s = c.signal(0);
        let e2 = 0;
        const r = c.root((r) => {
            /** Owns a child, so it is queued in SCOPES, ahead of RECEIVERS. */
            r.effect(s, (v, cx) => {
                cx.effect(() => {});
                if (v === 1) {
                    throw new Error("boom");
                }
            });
            r.effect(s, () => { e2++; });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(e2).toBe(2);
        c.set(s, 2);
        expect(e2).toBe(3);
        c.dispose(r);
    });

    /**
     * Expected: `out.set(v)`, made by an effect that ran fine, is applied
     * (as effect.test.js "throws on error inside batch" expects for
     * other mutations).
     * Actual: out stays 0. The queued write is dropped.
     * Root cause: the do/while exits on `thrown` (src/internal.js:4358) and
     * the finally zeroes SENDER_COUNT (src/internal.js:4361-4366) with the
     * effect's write still queued.
     */
    test("an unrecovered effect error does not drop writes queued by effects that already ran", () => {
        const s = c.signal(0);
        const out = c.signal(0);
        const r = c.root((r) => {
            r.effect(s, (v, c) => { c.set(out, v); });
            r.effect(s, (v) => { if (v === 1) throw new Error("boom"); });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(c.peek(out)).toBe(1);
        c.dispose(r);
    });

    /**
     * Expected: a batch whose callback throws either discards its writes or
     * applies them. Either way, an unrelated later write must not commit them.
     * Actual: `a` stays 0 after the throw, then becomes 1 (and its effect
     * runs) when the unrelated b.set(1) flushes.
     * Root cause: batch() runs fn() then flush() in one try
     * (src/internal.js:4389-4393). On a throw, flush is skipped but
     * SENDER_COUNT/FLAG_SCHEDULED stay as they were, and nothing schedules a drain.
     */
    test("a batch whose callback throws does not leave its writes for an unrelated flush to commit", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        let runs = 0;
        const r = c.root((r) => {
            r.effect(a, () => { runs++; });
        });
        expect(() => {
            c.batch(() => {
                c.set(a, 1);
                throw new Error("abort");
            });
        }).toThrow();
        const before = c.peek(a);
        c.set(b, 1);
        expect(c.peek(a)).toBe(before);
        expect(runs).toBe(before === 0 ? 1 : 2);
        c.dispose(r);
    });

    test("a recovered effect error mid-flush keeps sibling writes and later updates intact", () => {
        const s = c.signal(0);
        const out = c.signal(0);
        let recovered = 0;
        const r = c.root((r) => {
            r.recover(() => { recovered++; return true; });
            r.effect(s, (v) => { if (v === 1) throw new Error("boom"); });
            r.effect(s, (v, c) => { c.set(out, v * 10); });
        });
        c.set(s, 1);
        expect(recovered).toBe(1);
        expect(c.peek(out)).toBe(10);
        c.set(s, 2);
        expect(c.peek(out)).toBe(20);
        c.dispose(r);
    });

    test("a runaway cycle throws and unrelated signals and effects keep working", () => {
        const s = c.signal(0);
        const other = c.signal(0);
        const seen: number[] = [];
        const r = c.root((r) => {
            r.effect(s, (v, c) => { if (v > 0) c.set(s, v + 1); });
        });
        let caught = null;
        try {
            c.set(s, 1);
        } catch (e) {
            caught = e;
        }
        expect(caught.type).toBe(Defect.Panic);
        expect(caught.error.message).toBe("Cycle detected");
        expect(caught.inner).toBe(null);
        c.dispose(r);

        const r2 = c.root((r) => {
            r.effect(other, (v) => { seen.push(v); });
        });
        c.set(other, 1);
        c.batch(() => {
            c.set(other, 2);
            c.set(other, 3);
        });
        c.set(s, -1);
        expect(c.peek(s)).toBe(-1);
        expect(seen).toEqual([0, 1, 3]);
        c.dispose(r2);
    });
});

describe("re-entrant flush", () => {
    /**
     * Expected: flush() inside an effect is harmless (nothing new to drain),
     * and the effect is not killed.
     * Actual: the nested flush walks RECEIVERS from 0 with the outer count,
     * hits the slot the outer loop already nulled, and throws
     * "null is not an object (evaluating 'node._flag')". The calling
     * effect is recovered/disposed as FATAL.
     * Root cause: flush() has no re-entrancy guard. It sets IDLE=false and
     * then IDLE=true unconditionally (src/internal.js:4277, 4360), and
     * flushEffects reads queue[i]._flag on slots that are already nulled
     * (src/internal.js:4235-4238).
     */
    test("flush() inside an effect does not crash when sibling effects are queued", () => {
        const s = c.signal(0);
        let errors = 0;
        let e1 = 0;
        const r = c.root((r) => {
            r.recover(() => { errors++; return true; });
            r.effect(s, () => { e1++; flush(); });
            r.effect(s, () => {});
        });
        c.set(s, 1);
        expect(errors).toBe(0);
        c.set(s, 2);
        expect(e1).toBe(3);
        c.dispose(r);
    });

    /**
     * Expected: a compute that calls flush() still computes its value.
     * Actual: comp.get() is { error: TypeError, type: FATAL }.
     * Root cause: the same nested flush() problem (src/internal.js:4235, 4277, 4360).
     */
    test("flush() inside a compute does not turn the compute into a FATAL error", () => {
        const s = c.signal(0);
        let comp!: Compute<number>;
        const r = c.root((r) => {
            r.recover(() => true);
            comp = r.compute((cx) => { const v = cx.get(s); flush(); return v; });
            r.effect((cx) => { cx.get(comp); });
            r.effect(s, () => {});
        });
        c.set(s, 1);
        expect(c.peek(comp)).toBe(1);
        c.dispose(r);
    });

    /**
     * Expected: a root created inside an effect can write signals during setup.
     * Actual: startRoot forces IDLE = true (src/internal.js:4144-4145), so
     * x.set() in the root body flushes synchronously inside the running
     * outer flush. That nested flush crashes on the nulled RECEIVERS slot,
     * and the outer effect is reported FATAL.
     */
    test("a root created inside an effect can write a signal without corrupting the outer flush", () => {
        const s = c.signal(0);
        const x = c.signal(0);
        let errors = 0;
        let inner = null as Root | null;
        const r = c.root((r) => {
            r.recover(() => { errors++; return true; });
            r.effect(s, (v, c) => {
                if (v) {
                    inner = c.root((r) => { r.set(x, v); });
                }
            });
            r.effect(s, () => {});
        });
        c.set(s, 1);
        expect(errors).toBe(0);
        expect(c.peek(x)).toBe(1);
        c.dispose(inner!);
        c.dispose(r);
    });

    /**
     * Expected: writes after an explicit flush() inside batch() stay
     * coalesced until the batch ends (effect sees "1:3", never "1:2").
     * Actual: seen is ["0:0", "1:0", "1:2", "1:3"].
     * Root cause: flush()'s finally sets IDLE = true (src/internal.js:4360)
     * while batch() is still running fn(), so later set() calls take the
     * idle path and flush on every write.
     */
    test("flush() inside batch keeps later writes in the batch coalesced", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const seen: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => { seen.push(cx.get(a) + ":" + cx.get(b)); });
        });
        c.batch(() => {
            c.set(a, 1);
            flush();
            c.set(b, 2);
            c.set(b, 3);
        });
        expect(seen).toEqual(["0:0", "1:0", "1:3"]);
        c.dispose(r);
    });

    test("an idle updater may call set() and batch() on other signals", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const d = c.signal(0);
        const seen: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => { seen.push([cx.get(a), cx.get(b), cx.get(d)].join(",")); });
        });
        c.set(a, (v) => {
            c.set(b, 1);
            c.batch(() => { c.set(d, 2); });
            return v + 1;
        });
        expect([c.peek(a), c.peek(b), c.peek(d)]).toEqual([1, 1, 2]);
        expect(seen[seen.length - 1]).toBe("1,1,2");
        c.dispose(r);
    });

    test("an inner batch that throws (caught) still lets the outer batch flush once", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        let runs = 0;
        const r = c.root((r) => {
            r.effect((cx) => { cx.get(a); cx.get(b); runs++; });
        });
        runs = 0;
        c.batch(() => {
            c.set(a, 1);
            try {
                c.batch(() => {
                    c.set(b, 2);
                    throw new Error("inner");
                });
            } catch (e) { }
            expect(c.peek(a)).toBe(0);
        });
        expect(c.peek(a)).toBe(1);
        expect(c.peek(b)).toBe(2);
        expect(runs).toBe(1);
        c.dispose(r);
    });
});

describe("writes scheduled while the sender queue drains", () => {
    /**
     * Expected: b.set(5), issued from an updater that runs at drain time,
     * is applied.
     * Actual: b stays 0. The write is lost.
     * Root cause: the drain iterates a snapshot `count` and then sets
     * SENDER_COUNT = 0 (src/internal.js:4291-4303). Entries appended past
     * `count` while draining are discarded (and their FLAG_SCHEDULED is left set).
     */
    test("set() from an updater running at drain time is applied", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        c.batch(() => {
            c.set(a, (v) => {
                c.set(b, 5);
                return v + 1;
            });
        });
        expect(c.peek(a)).toBe(1);
        expect(c.peek(b)).toBe(5);
    });

    /**
     * The same, from a post made in a batch: a write its fn makes before
     * it waits lands with the batch.
     * PORTED to callbacks (2026-11-28).
     */
    test("a write made synchronously by a post in a batch is applied", async () => {
        const r = c.channel("a");
        const saving = c.signal(false);
        c.batch(() => {
            c.post(r, (cx) => {
                cx.set(r, "b");
                cx.set(saving, true);
                return new Promise(() => {});
            });
        });
        await settle();
        expect(c.peek(r)).toBe("b");
        expect(c.peek(saving)).toBe(true);
    });

    /**
     * Expected: notify() from an updater reaches the subscribers of `b`.
     * Actual: the subscriber never runs. The poke entry is appended past
     * `count` and dropped (src/internal.js:4291-4303).
     */
    test("notify() from an updater running at drain time reaches subscribers", () => {
        const a = c.signal(0);
        const b = c.signal({ n: 0 });
        let runs = 0;
        const r = c.root((r) => {
            r.effect(b, () => { runs++; });
        });
        runs = 0;
        c.batch(() => {
            c.set(a, (v) => {
                c.peek(b).n = 1;
                c.touch(b);
                return v + 1;
            });
        });
        expect(runs).toBe(1);
        c.dispose(r);
    });
});

describe("contextual writes (c.set)", () => {
    /**
     * Expected: after trigger.set(5), comp (which reads `a`) reflects a = 5.
     * Actual: comp.get() returns 0, a stale value, and never recomputes.
     * Root cause: in the same drain, assign(a) marks comp STALE, then
     * comp's own guarded write to `b` runs guardedAssign, whose finally
     * does `receiver._flag &= ~(FLAG_STALE | FLAG_PENDING)`
     * (src/internal.js:2016). That wipes staleness that came from another
     * dependency.
     */
    test("a compute's own c.set does not erase staleness caused by another dependency", () => {
        const trigger = c.signal(0);
        const a = c.signal(0);
        const b = c.signal(0);
        let comp!: Compute<number>;
        const r = c.root((r) => {
            r.effect(trigger, (t, c) => { if (t) c.set(a, t); });
            comp = r.compute((cx) => {
                cx.get(trigger);
                const v = cx.get(a);
                cx.set(b, v);
                return v;
            });
            r.effect((cx) => { cx.get(comp); });
        });
        c.set(trigger, 5);
        expect(c.peek(a)).toBe(5);
        expect(c.peek(comp)).toBe(5);
        c.dispose(r);
    });

    /**
     * Expected: the effect re-runs with a = 7 (an external write to a dep).
     * Actual: seen is [0, 0]. The effect is marked STALE by assign(a), then
     * its own guarded write's finally clears FLAG_STALE (src/internal.js:2016),
     * so flushEffects skips it.
     */
    test("an effect's own c.set does not swallow an external write to another dependency in the same drain", () => {
        const trigger = c.signal(0);
        const a = c.signal(0);
        const b = c.signal(0);
        const seen: number[] = [];
        const r = c.root((r) => {
            r.effect(trigger, (t, c) => { if (t) c.set(a, t); });
            r.effect((cx) => {
                cx.get(trigger);
                seen.push(cx.get(a));
                cx.set(b, seen.length);
            });
        });
        c.set(trigger, 7);
        expect(seen).toEqual([0, 0, 7]);
        c.dispose(r);
    });

    /**
     * README interceptor pattern: the effect normalizes `name` and writes
     * back a correction with c.set. Another effect writes "CAROL" in the
     * same pass.
     * Expected: the interceptor sees "CAROL" and normalizes it to "carol".
     * Actual: name stays "CAROL" and the interceptor never sees it.
     * Root cause: the drain notifies once per sender. guardedAssign(name)
     * runs first with the interceptor paused, and assign() clears
     * FLAG_SCHEDULED (src/internal.js:648-651). So the later external
     * assign(name, "CAROL") does not notify, and the only receiver that
     * missed the first notification never hears about it.
     */
    test("an interceptor still sees an external write that drains after its own guarded write", () => {
        const name = c.signal("alice");
        const trigger = c.signal(0);
        const seen: string[] = [];
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(name);
                seen.push(v);
                const low = v.toLowerCase();
                if (low !== v) {
                    cx.set(name, low);
                }
            });
            r.effect(trigger, (t, c) => { if (t) c.set(name, "CAROL"); });
        });
        c.batch(() => {
            c.set(name, "BOB");
            c.set(trigger, 1);
        });
        /** Changed 2026-11-23 (snapshot): the contextual-write guard is
         *  dropped: "bob" and "CAROL" land in one tick, the last wins, and
         *  the interceptor runs again on its own "carol", which it keeps. */
        expect(seen).toEqual(["alice", "BOB", "CAROL", "carol"]);
        expect(c.peek(name)).toBe("carol");
        c.dispose(r);
    });

    /**
     * Expected: a writer that reads its target through a compute still sees
     * later external writes.
     * Actual (before fix 10): seen stays [0]. The guarded write marked the
     * compute STALE and its PENDING to the paused writer was cleared, so the
     * compute stayed stale with the writer unmarked. notify() stops at an
     * already-stale compute, so no later write reached the writer.
     */
    test("a writer that reads its target through a compute still sees later writes", () => {
        const s = c.signal(0);
        const seen: number[] = [];
        const r = c.root((r) => {
            const x = r.compute(s, (v) => v * 10);
            r.effect((cx) => {
                const v = cx.get(x);
                seen.push(v);
                if (v === 0) {
                    cx.set(s, 1);
                }
            });
        });
        expect(c.peek(s)).toBe(1);
        c.set(s, 2);
        /** Changed 2026-11-23 (snapshot): the guard is dropped, so its own write runs it again (10). */
        expect(seen).toEqual([0, 10, 20]);
        c.dispose(r);
    });

    /** The interceptor case above, reading `name` through a compute. */
    test("an interceptor reading through a compute sees an external write in the same drain", () => {
        const name = c.signal("alice");
        const trigger = c.signal(0);
        const seen: string[] = [];
        const r = c.root((r) => {
            const x = r.compute(name, (v) => v);
            r.effect((cx) => {
                const v = cx.get(x);
                seen.push(v);
                const low = v.toLowerCase();
                if (low !== v) {
                    cx.set(name, low);
                }
            });
            r.effect(trigger, (t, c) => { if (t) c.set(name, "CAROL"); });
        });
        c.batch(() => {
            c.set(name, "BOB");
            c.set(trigger, 1);
        });
        /** Changed 2026-11-23 (snapshot): the contextual-write guard is
         *  dropped: "bob" and "CAROL" land in one tick, the last wins, and
         *  the interceptor runs again on its own "carol", which it keeps. */
        expect(seen).toEqual(["alice", "BOB", "CAROL", "carol"]);
        expect(c.peek(name)).toBe("carol");
        c.dispose(r);
    });

    /**
     * Expected: c.set on a signal(v, false) with a void updater keeps the
     * mutated object, like set() and the queued c.set path do.
     * Actual: the value becomes undefined.
     * Root cause: the IDLE branch of contextSet does `_value = value(sender._value)`
     * and writes it unconditionally (src/internal.js:2054, 2067). It lacks
     * the `write = false` handling for FLAG_MUTABLE in set()/assign().
     * PORTED to callbacks (2026-11-28).
     */
    test("c.touch(s, fn) in a step keeps the changed value", async () => {
        const list = c.signal([] as number[]);
        let runs = 0;
        const r = c.root((r) => {
            r.effect(list, () => { runs++; });
            r.spawn((cx) => {
                cx.suspend(Promise.resolve(), () => {
                    cx.touch(list, (arr) => { arr.push(1); });
                });
            });
        });
        await settle();
        expect(c.peek(list)).toEqual([1]);
        expect(runs).toBe(2);
        c.dispose(r);
    });

    test("c.set of a dep inside a batch with other writes runs the writer once more", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        let runs = 0;
        const r = c.root((r) => {
            r.effect((cx) => {
                runs++;
                const v = cx.get(a);
                cx.get(b);
                cx.set(b, v * 2);
            });
        });
        runs = 0;
        c.batch(() => {
            c.set(a, 3);
        });
        expect(c.peek(b)).toBe(6);
        /** Changed 2026-11-23 (snapshot): the guard is dropped, so its own
         *  write of b runs it once more, which writes 6 again: no change. */
        expect(runs).toBe(2);
        c.dispose(r);
    });
});

describe("notify() interplay", () => {
    test("notify() and a changing set in one batch notify subscribers once", () => {
        const s = c.signal(0);
        let runs = 0;
        const r = c.root((r) => {
            r.effect(s, () => { runs++; });
        });
        runs = 0;
        c.batch(() => {
            c.touch(s);
            c.set(s, 1);
            c.touch(s);
        });
        expect(runs).toBe(1);
        expect(c.peek(s)).toBe(1);
        c.dispose(r);
    });
});

describe("ordering and glitch-freedom", () => {
    test("an effect sees a consistent snapshot of signals and a derived compute written in one batch", () => {
        const a = c.signal(1);
        const b = c.signal(2);
        const seen: string[] = [];
        const r = c.root((r) => {
            const sum = r.compute((cx) => cx.get(a) + cx.get(b));
            r.effect((cx) => {
                seen.push([cx.get(a), cx.get(b), cx.get(sum)].join(","));
            });
        });
        c.batch(() => {
            c.set(a, 10);
            c.set(b, 20);
            c.set(a, (v) => v + 1);
        });
        expect(seen).toEqual(["1,2,3", "11,20,31"]);
        c.dispose(r);
    });

    test("two c.touch(s, fn) in one batch notify once with both changes", () => {
        const obj = c.signal({ n: 0 });
        const seen: number[] = [];
        const r = c.root((r) => {
            r.effect(obj, (o) => { seen.push(o.n); });
        });
        c.batch(() => {
            c.touch(obj, (o) => { o.n++; });
            c.touch(obj, (o) => { o.n++; });
        });
        expect(seen).toEqual([0, 2]);
        c.dispose(r);
    });
});

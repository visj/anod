import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";

describe("Signal.set", () => {
  describe("updater callback deferral", () => {
    test("set with updater defers callback to drain time", () => {
      const s1 = c.signal(0);
      const s2 = c.signal(0);

      /** Two effects that both increment s2 when s1 changes.
       *  With deferred callbacks, first drain resolves fn(0)=1,
       *  second resolves fn(1)=2. With eager callbacks, both
       *  resolve fn(0)=1 at call time, so final value is 1. */
      c.effect(s1, (v, c) => {
        if (v > 0) {
          c.set(s2, (prev) => prev + 1);
        }
      });
      c.effect(s1, (v, c) => {
        if (v > 0) {
          c.set(s2, (prev) => prev + 1);
        }
      });

      c.set(s1, 1);
      expect(c.peek(s2)).toBe(2);
    });

    test("set with updater resolves against drain-time value", () => {
      const s1 = c.signal(0);
      const s2 = c.signal(10);

      /** Effect sets s2 to a plain value, then an updater. The
       *  updater must see the scheduled value (20), not the
       *  original (10). */
      c.effect(s1, (v, c) => {
        if (v > 0) {
          c.set(s2, 20);
          c.set(s2, (prev) => prev + 5);
        }
      });

      c.set(s1, 1);
      expect(c.peek(s2)).toBe(25);
    });
  });

  describe("writes inside a run", () => {
    test("set from inside effect schedules to drain queue", () => {
      const s1 = c.signal(0);
      const s2 = c.signal(100);
      let observed: string[] = [];

      /** This effect reads both signals. It must see a consistent
       *  snapshot within each run — s2 should not change mid-cycle. */
      c.effect((cx) => {
        observed.push(cx.get(s1) + ":" + cx.get(s2));
      });

      /** This effect writes to s2 when s1 changes. */
      c.effect(s1, (v, c) => {
        if (v > 0) {
          c.set(s2, 200);
        }
      });

      c.set(s1, 1);
      /** First run: both effects see s1=1, s2=100.
       *  The set schedules s2=200 for the next drain cycle.
       *  Second run: first effect re-runs with s2=200. */
      expect(observed).toEqual(["0:100", "1:100", "1:200"]);
    });

    /** Changed 2026-11-23 (snapshot): the write guard is dropped. */
    test("the writer is re-run by its own write, until it writes no change", () => {
      const s = c.signal(0), t = c.signal(0);
      const log: number[][] = [];
      c.effect((cx) => {
        const tv = cx.get(t);
        const sv = cx.get(s);
        log.push([tv, sv]);
        if (tv > 0 && sv !== tv * 10) {
          cx.set(s, tv * 10);
        }
      });
      c.set(t, 1);
      expect(log).toEqual([[0, 0], [1, 0], [1, 10]]);
      c.set(s, 3);
      expect(log).toEqual([[0, 0], [1, 0], [1, 10], [1, 3], [1, 10]]);
      expect(c.peek(s)).toBe(10);

      const u = c.signal(0);
      let runs = 0;
      c.effect((cx) => {
        runs++;
        const v = cx.get(u);
        if (v < 5) {
          cx.set(u, v + 1);
        }
      });
      expect(c.peek(u)).toBe(5);
      expect(runs).toBe(6);
    });

    test("a later write by another node in the same drain still re-runs the writer", () => {
      const s = c.signal(0), go = c.signal(0);
      const log: string[] = [];
      c.effect((cx) => {
        log.push("A " + cx.get(s));
        if (cx.get(go) === 1) {
          cx.set(s, 1);
        }
      });
      c.effect((cx) => {
        if (cx.get(go) === 1) {
          cx.set(s, 2);
        }
      });
      c.set(go, 1);
      /** B's 2 wins the tick and re-runs A, whose 1 re-runs it once more; its next 1 is no change. */
      expect(log).toEqual(["A 0", "A 0", "A 2", "A 1"]);
      expect(c.peek(s)).toBe(1);
    });

    test("a writer that reads the signal it writes through a compute re-runs once on its own write", () => {
      const s = c.signal(1), go = c.signal(0);
      let runs = 0;
      const seen: number[] = [];
      const k = c.compute((cx) => cx.get(s) * 10);
      c.effect((cx) => {
        runs++;
        cx.get(k);
        if (cx.get(go)) {
          cx.set(s, cx.get(go));
        }
      });
      c.effect(k, (v) => { seen.push(v); });
      c.set(go, 4);
      expect(runs).toBe(3);
      expect(seen).toEqual([10, 40]);
      c.set(s, 5);
      expect(runs).toBe(5);
      expect(seen).toEqual([10, 40, 50, 40]);
    });

    test("a compute writer re-runs once on its own write, and not on a later no-op change", () => {
      const t = c.signal(0), s = c.signal(0), w = c.signal(0);
      const d = c.compute((cx) => cx.get(s) + (cx.get(w) > 100 ? 1 : 0));
      let runs = 0;
      const writer = c.compute((cx) => {
        runs++;
        const tv = cx.get(t);
        cx.get(d);
        if (tv > 0) {
          cx.set(s, tv * 10);
        }
        return tv;
      });
      c.effect((cx) => { cx.get(writer); });
      c.set(t, 1);
      expect(runs).toBe(3);
      /** d stays 10. */
      c.set(w, 1);
      expect(runs).toBe(3);
    });

    test("a bound effect is re-run once by the write it made through its dep, and not by a later no-op change", () => {
      const s = c.signal(0), w = c.signal(0);
      const d = c.compute((cx) => cx.get(s) + (cx.get(w) > 100 ? 1 : 0));
      const log: number[] = [];
      let n = 0;
      c.effect(d, (v, cx) => {
        log.push(v);
        if (n++ === 0) {
          cx.set(s, 5);
        }
      });
      /** d stays 5. */
      c.set(w, 1);
      expect(log).toEqual([0, 5]);
    });

    test("an EAGER compute that writes a signal it reads re-runs once on each own write", () => {
      /** Changed 2026-11-23 (snapshot): the root fn is a run, so the reader made in it first sees the old mirror. */
      const src = c.signal(1), mirror = c.signal(0);
      let runs = 0;
      const seen: number[] = [];
      c.root((r) => {
        r.compute((cx) => {
          runs++;
          const v = cx.get(src) + cx.get(mirror);
          cx.set(mirror, cx.get(src) * 10);
          return v;
        }, void 0, Mode.Eager);
        r.effect(mirror, (m) => { seen.push(m); });
      });
      c.set(src, 2);
      expect(runs).toBe(4);
      expect(seen).toEqual([0, 10, 20]);
    });

    /** Changed 2026-11-23 (snapshot): the write guard is dropped. */
    test("a write from a cleanup re-runs the node too, until it writes no change", () => {
      const s = c.signal(0), t = c.signal(0);
      const log: number[][] = [];
      c.effect((cx) => {
        const tv = cx.get(t);
        const sv = cx.get(s);
        log.push([tv, sv]);
        cx.cleanup(() => { cx.set(s, sv + 1); });
      });
      c.set(t, 1);
      expect(log).toEqual([[0, 0], [1, 0], [1, 1]]);
      expect(c.peek(s)).toBe(1);
    });

    test("a lazy compute's write lands when a read pulls it, not before", () => {
      const s = c.signal(1), out = c.signal(0);
      const d = c.compute((cx) => {
        cx.set(out, cx.get(s) * 2);
        return 1;
      });
      expect(c.peek(out)).toBe(2);
      c.set(s, 5);
      expect(c.peek(out)).toBe(2);
      c.peek(d);
      expect(c.peek(out)).toBe(10);
    });

    test("get() of a compute whose dep writes a signal it reads returns the value from before that write", () => {
      /** Changed 2026-11-23 (snapshot): D's write lands in the next tick; the pull returns K on the values it read. */
      const s = c.signal(0), src = c.signal(1);
      const d = c.compute((cx) => {
        const v = cx.get(src);
        cx.set(s, v * 100);
        return v;
      });
      const k = c.compute((cx) => cx.get(d) + cx.get(s));
      c.set(src, 2);
      expect(c.peek(k)).toBe(102);
      expect(c.peek(k)).toBe(202);
    });

    test("writes from cleanups during a root's disposal reach readers outside the root, not inside", () => {
      const s = c.signal(0);
      const log: string[] = [];
      const r = c.root((r) => {
        r.effect((cx) => { log.push("in " + cx.get(s)); });
        r.effect((cx) => { cx.cleanup(() => { cx.set(s, 1); }); });
      });
      c.effect((cx) => { log.push("out " + cx.get(s)); });
      c.dispose(r);
      expect(log).toEqual(["in 0", "out 0", "out 1"]);
    });

    test("a compute's own write to a signal it does not read keeps it stale for a write to its dep in the same drain", () => {
      const trigger = c.signal(0), a = c.signal(0), b = c.signal(0);
      c.effect(trigger, (t, c) => { if (t) c.set(a, t); });
      const comp = c.compute((cx) => {
        cx.get(trigger);
        const v = cx.get(a);
        cx.set(b, v);
        return v;
      });
      c.effect((cx) => { cx.get(comp); });
      c.set(trigger, 5);
      expect(c.peek(a)).toBe(5);
      expect(c.peek(comp)).toBe(5);
    });

    test("an effect's own write to a signal it does not read keeps a write to its dep in the same drain", () => {
      const trigger = c.signal(0), a = c.signal(0), b = c.signal(0);
      const seen: number[] = [];
      c.effect(trigger, (t, c) => { if (t) c.set(a, t); });
      c.effect((cx) => {
        cx.get(trigger);
        seen.push(cx.get(a));
        cx.set(b, seen.length);
      });
      c.set(trigger, 7);
      expect(seen).toEqual([0, 0, 7]);
    });

    test("an interceptor reading its signal through a compute sees another node's write in the same drain", () => {
      /** It lowercases what it reads; "BOB" and "CAROL" land in one tick, the last wins, and it keeps its own "carol". */
      const name = c.signal("alice"), trigger = c.signal(0);
      const seen: string[] = [];
      const x = c.compute(name, (v) => v);
      c.effect((cx) => {
        const v = cx.get(x);
        seen.push(v);
        const low = v.toLowerCase();
        if (low !== v) {
          cx.set(name, low);
        }
      });
      c.effect(trigger, (t, c) => { if (t) c.set(name, "CAROL"); });
      c.batch(() => {
        c.set(name, "BOB");
        c.set(trigger, 1);
      });
      expect(seen).toEqual(["alice", "BOB", "CAROL", "carol"]);
      expect(c.peek(name)).toBe("carol");
    });
  });

  describe("chained writers", () => {
    test("three chained writers settle after one write, and the end's reader runs once", () => {
      const a = c.signal(0), b = c.signal(0), d = c.signal(0), e = c.signal(0);
      const seen: number[] = [];
      c.effect((cx) => { seen.push(cx.get(e)); });
      c.effect((cx) => { cx.set(e, cx.get(d) + 1); });
      c.effect((cx) => { cx.set(d, cx.get(b) + 1); });
      c.effect((cx) => { cx.set(b, cx.get(a) + 1); });
      expect(c.peek(e)).toBe(3);
      seen.length = 0;
      c.set(a, 10);
      expect([c.peek(b), c.peek(d), c.peek(e)]).toEqual([11, 12, 13]);
      expect(seen).toEqual([13]);
    });

    test("two effects writing one signal in the same flush: the later write wins, and readers run once", () => {
      const go = c.signal(0), s = c.signal("init");
      const seen: string[] = [];
      c.effect((cx) => { seen.push(cx.get(s)); });
      c.effect((cx) => { if (cx.get(go)) { cx.set(s, "first"); } });
      c.effect((cx) => { if (cx.get(go)) { cx.set(s, "second"); } });
      c.set(go, 1);
      expect(seen).toEqual(["init", "second"]);
    });

    test("a lazy compute over a signal an effect writes is fresh for a reader created before the writer", () => {
      const src = c.signal(1), mid = c.signal(0);
      const seen: string[] = [];
      c.root((r) => {
        const view = r.compute((cx) => "v" + cx.get(mid));
        r.effect(view, (v) => { seen.push(v); });
        r.effect((cx) => { cx.set(mid, cx.get(src) + 1); });
      });
      c.set(src, 5);
      expect(seen).toEqual(["v0", "v2", "v6"]);
    });
  });

  describe("queued writes", () => {
    test("inside batch, updaters run in queue order", () => {
      const s1 = c.signal(0);
      c.batch(() => {
        c.set(s1, (v) => v + 1);
        c.set(s1, (v) => v * 10);
      });
      expect(c.peek(s1)).toBe(10);
    });

    test("inside batch, the last write wins even when it matches the current value", () => {
      const s1 = c.signal(0);
      c.batch(() => {
        c.set(s1, 1);
        c.set(s1, 0);
      });
      expect(c.peek(s1)).toBe(0);
    });

    test("an unchanged write does not hide a later change from subscribers", () => {
      const s1 = c.signal(0);
      let runs = 0;
      c.effect(s1, () => { runs++; });
      runs = 0;

      c.batch(() => {
        c.set(s1, (v) => v);
        c.set(s1, (v) => v + 1);
      });
      expect(c.peek(s1)).toBe(1);
      expect(runs).toBe(1);
    });

    test("an updater that writes another signal: both land in one flush, and readers run once", () => {
      const a = c.signal(1), b = c.signal(10);
      const seen: number[][] = [];
      c.effect((cx) => { seen.push([cx.get(a), cx.get(b)]); });
      c.batch(() => {
        c.set(a, (v) => {
          c.set(b, 20);
          return v + 1;
        });
      });
      expect(seen).toEqual([[1, 10], [2, 20]]);
    });

    test("an updater run outside a batch may write other signals and batch() them", () => {
      const a = c.signal(0), b = c.signal(0), d = c.signal(0);
      const seen: string[] = [];
      c.effect((cx) => { seen.push([cx.get(a), cx.get(b), cx.get(d)].join(",")); });
      c.set(a, (v) => {
        c.set(b, 1);
        c.batch(() => { c.set(d, 2); });
        return v + 1;
      });
      expect([c.peek(a), c.peek(b), c.peek(d)]).toEqual([1, 1, 2]);
      expect(seen[seen.length - 1]).toBe("1,1,2");
    });

    /** Changed 2026-11-23 (snapshot): an updater runs at the c.set call, and reads the snapshot. */
    test("an updater that reads a derived value mid-batch sees the writes queued before it, and leaves it fresh for the writes after it", () => {
      const price = c.signal(10), qty = c.signal(1), history = c.signal<string[]>([]);
      const seen: string[] = [];
      const total = c.compute((cx) => cx.get(price) * cx.get(qty));
      const label = c.compute((cx) => "$" + cx.get(total));
      c.effect(label, (v) => { seen.push(v); });
      c.batch(() => {
        c.set(qty, 2);
        c.set(history, (h) => h.concat([c.peek(label) as string]));
        c.set(price, 20);
      });
      /** Changed 2026-11-30: the updater runs as the tick commits, after the write of qty. */
      expect(c.peek(history)).toEqual(["$20"]);
      expect(c.peek(label)).toBe("$40");
      expect(seen).toEqual(["$10", "$40"]);
    });

    test("a compute an updater pulls between two writes of one signal catches the second write", () => {
      const s = c.signal(0), log = c.signal<number[]>([]);
      const dbl = c.compute((cx) => cx.get(s) * 2);
      const seen: number[] = [];
      c.effect((cx) => { seen.push(cx.get(dbl)); });
      c.batch(() => {
        c.set(s, 7);
        c.set(log, (l) => l.concat([c.peek(dbl) as number]));
        c.set(s, 5);
      });
      /** Changed 2026-11-30: the updater runs as the tick commits, after the first write of s. */
      expect(c.peek(log)).toEqual([14]);
      expect(c.peek(dbl)).toBe(10);
      expect(seen).toEqual([0, 10]);
    });
  });
});

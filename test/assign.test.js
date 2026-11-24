import { describe, test, expect } from "#test-runner";
import { signal, root, batch, c, EAGER } from "#anod";

describe("Signal.set", () => {
  describe("updater callback deferral", () => {
    test("set with updater defers callback to drain time", () => {
      const s1 = signal(0);
      const s2 = signal(0);

      /** Two effects that both increment s2 when s1 changes.
       *  With deferred callbacks, first drain resolves fn(0)=1,
       *  second resolves fn(1)=2. With eager callbacks, both
       *  resolve fn(0)=1 at call time, so final value is 1. */
      c.effect(s1, (v) => {
        if (v > 0) {
          c.set(s2, (prev) => prev + 1);
        }
      });
      c.effect(s1, (v) => {
        if (v > 0) {
          c.set(s2, (prev) => prev + 1);
        }
      });

      c.set(s1, 1);
      expect(s2.get()).toBe(2);
    });

    test("set with updater resolves against drain-time value", () => {
      const s1 = signal(0);
      const s2 = signal(10);

      /** Effect sets s2 to a plain value, then an updater. The
       *  updater must see the scheduled value (20), not the
       *  original (10). */
      c.effect(s1, (v) => {
        if (v > 0) {
          c.set(s2, 20);
          c.set(s2, (prev) => prev + 5);
        }
      });

      c.set(s1, 1);
      expect(s2.get()).toBe(25);
    });
  });

  describe("writes inside a run", () => {
    test("set from inside effect schedules to drain queue", () => {
      const s1 = signal(0);
      const s2 = signal(100);
      let observed = [];

      /** This effect reads both signals. It must see a consistent
       *  snapshot within each run — s2 should not change mid-cycle. */
      c.effect((cx) => {
        observed.push(cx.val(s1) + ":" + cx.val(s2));
      });

      /** This effect writes to s2 when s1 changes. */
      c.effect(s1, (v) => {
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
      const s = signal(0), t = signal(0);
      const log = [];
      c.effect((cx) => {
        const tv = cx.val(t);
        const sv = cx.val(s);
        log.push([tv, sv]);
        if (tv > 0 && sv !== tv * 10) {
          cx.set(s, tv * 10);
        }
      });
      c.set(t, 1);
      expect(log).toEqual([[0, 0], [1, 0], [1, 10]]);
      c.set(s, 3);
      expect(log).toEqual([[0, 0], [1, 0], [1, 10], [1, 3], [1, 10]]);
      expect(s.get()).toBe(10);

      const u = signal(0);
      let runs = 0;
      c.effect((cx) => {
        runs++;
        const v = cx.val(u);
        if (v < 5) {
          cx.set(u, v + 1);
        }
      });
      expect(u.get()).toBe(5);
      expect(runs).toBe(6);
    });

    test("a later write by another node in the same drain still re-runs the writer", () => {
      const s = signal(0), go = signal(0);
      const log = [];
      c.effect((cx) => {
        log.push("A " + cx.val(s));
        if (cx.val(go) === 1) {
          cx.set(s, 1);
        }
      });
      c.effect((cx) => {
        if (cx.val(go) === 1) {
          cx.set(s, 2);
        }
      });
      c.set(go, 1);
      /** B's 2 wins the tick and re-runs A, whose 1 re-runs it once more; its next 1 is no change. */
      expect(log).toEqual(["A 0", "A 0", "A 2", "A 1"]);
      expect(s.get()).toBe(1);
    });

    test("a writer that reads the signal it writes through a compute re-runs once on its own write", () => {
      const s = signal(1), go = signal(0);
      let runs = 0;
      const seen = [];
      const k = c.compute((cx) => cx.val(s) * 10);
      c.effect((cx) => {
        runs++;
        cx.val(k);
        if (cx.val(go)) {
          cx.set(s, cx.val(go));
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
      const t = signal(0), s = signal(0), w = signal(0);
      const d = c.compute((cx) => cx.val(s) + (cx.val(w) > 100 ? 1 : 0));
      let runs = 0;
      const writer = c.compute((cx) => {
        runs++;
        const tv = cx.val(t);
        cx.val(d);
        if (tv > 0) {
          cx.set(s, tv * 10);
        }
        return tv;
      });
      c.effect((cx) => { cx.val(writer); });
      c.set(t, 1);
      expect(runs).toBe(3);
      /** d stays 10. */
      c.set(w, 1);
      expect(runs).toBe(3);
    });

    test("a bound effect is re-run once by the write it made through its dep, and not by a later no-op change", () => {
      const s = signal(0), w = signal(0);
      const d = c.compute((cx) => cx.val(s) + (cx.val(w) > 100 ? 1 : 0));
      const log = [];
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
      const src = signal(1), mirror = signal(0);
      let runs = 0;
      const seen = [];
      root((r) => {
        r.compute((cx) => {
          runs++;
          const v = cx.val(src) + cx.val(mirror);
          cx.set(mirror, cx.val(src) * 10);
          return v;
        }, void 0, EAGER);
        r.effect(mirror, (m) => { seen.push(m); });
      });
      c.set(src, 2);
      expect(runs).toBe(4);
      expect(seen).toEqual([0, 10, 20]);
    });

    /** Changed 2026-11-23 (snapshot): the write guard is dropped. */
    test("a write from a cleanup re-runs the node too, until it writes no change", () => {
      const s = signal(0), t = signal(0);
      const log = [];
      c.effect((cx) => {
        const tv = cx.val(t);
        const sv = cx.val(s);
        log.push([tv, sv]);
        cx.cleanup(() => { cx.set(s, sv + 1); });
      });
      c.set(t, 1);
      expect(log).toEqual([[0, 0], [1, 0], [1, 1]]);
      expect(s.get()).toBe(1);
    });

    test("a lazy compute's write lands when a read pulls it, not before", () => {
      const s = signal(1), out = signal(0);
      const d = c.compute((cx) => {
        cx.set(out, cx.val(s) * 2);
        return 1;
      });
      expect(out.get()).toBe(2);
      c.set(s, 5);
      expect(out.get()).toBe(2);
      d.get();
      expect(out.get()).toBe(10);
    });

    test("get() of a compute whose dep writes a signal it reads returns the value from before that write", () => {
      /** Changed 2026-11-23 (snapshot): D's write lands in the next tick; the pull returns K on the values it read. */
      const s = signal(0), src = signal(1);
      const d = c.compute((cx) => {
        const v = cx.val(src);
        cx.set(s, v * 100);
        return v;
      });
      const k = c.compute((cx) => cx.val(d) + cx.val(s));
      c.set(src, 2);
      expect(k.get()).toBe(102);
      expect(k.get()).toBe(202);
    });

    test("writes from cleanups during a root's disposal reach readers outside the root, not inside", () => {
      const s = signal(0);
      const log = [];
      const r = root((r) => {
        r.effect((cx) => { log.push("in " + cx.val(s)); });
        r.effect((cx) => { cx.cleanup(() => { cx.set(s, 1); }); });
      });
      c.effect((cx) => { log.push("out " + cx.val(s)); });
      r.dispose();
      expect(log).toEqual(["in 0", "out 0", "out 1"]);
    });
  });

  describe("chained writers", () => {
    test("three chained writers settle after one write, and the end's reader runs once", () => {
      const a = signal(0), b = signal(0), d = signal(0), e = signal(0);
      const seen = [];
      c.effect((cx) => { seen.push(cx.val(e)); });
      c.effect((cx) => { cx.set(e, cx.val(d) + 1); });
      c.effect((cx) => { cx.set(d, cx.val(b) + 1); });
      c.effect((cx) => { cx.set(b, cx.val(a) + 1); });
      expect(e.get()).toBe(3);
      seen.length = 0;
      c.set(a, 10);
      expect([b.get(), d.get(), e.get()]).toEqual([11, 12, 13]);
      expect(seen).toEqual([13]);
    });

    test("two effects writing one signal in the same flush: the later write wins, and readers run once", () => {
      const go = signal(0), s = signal("init");
      const seen = [];
      c.effect((cx) => { seen.push(cx.val(s)); });
      c.effect((cx) => { if (cx.val(go)) { cx.set(s, "first"); } });
      c.effect((cx) => { if (cx.val(go)) { cx.set(s, "second"); } });
      c.set(go, 1);
      expect(seen).toEqual(["init", "second"]);
    });

    test("a lazy compute over a signal an effect writes is fresh for a reader created before the writer", () => {
      const src = signal(1), mid = signal(0);
      const seen = [];
      root((r) => {
        const view = r.compute((cx) => "v" + cx.val(mid));
        r.effect(view, (v) => { seen.push(v); });
        r.effect((cx) => { cx.set(mid, cx.val(src) + 1); });
      });
      c.set(src, 5);
      expect(seen).toEqual(["v0", "v2", "v6"]);
    });
  });

  describe("queued writes", () => {
    test("inside batch, updaters run in queue order", () => {
      const s1 = signal(0);
      batch(() => {
        c.set(s1, (v) => v + 1);
        c.set(s1, (v) => v * 10);
      });
      expect(s1.get()).toBe(10);
    });

    test("inside batch, the last write wins even when it matches the current value", () => {
      const s1 = signal(0);
      batch(() => {
        c.set(s1, 1);
        c.set(s1, 0);
      });
      expect(s1.get()).toBe(0);
    });

    test("an unchanged write does not hide a later change from subscribers", () => {
      const s1 = signal(0);
      let runs = 0;
      c.effect(s1, () => { runs++; });
      runs = 0;

      batch(() => {
        c.set(s1, (v) => v);
        c.set(s1, (v) => v + 1);
      });
      expect(s1.get()).toBe(1);
      expect(runs).toBe(1);
    });

    test("an updater that writes another signal: both land in one flush, and readers run once", () => {
      const a = signal(1), b = signal(10);
      const seen = [];
      c.effect((cx) => { seen.push([cx.val(a), cx.val(b)]); });
      batch(() => {
        c.set(a, (v) => {
          c.set(b, 20);
          return v + 1;
        });
      });
      expect(seen).toEqual([[1, 10], [2, 20]]);
    });

    /** Changed 2026-11-23 (snapshot): an updater runs at the c.set call, and reads the snapshot. */
    test("an updater that reads a derived value mid-batch sees the snapshot, and leaves it fresh for the writes after it", () => {
      const price = signal(10), qty = signal(1), history = signal([]);
      const seen = [];
      const total = c.compute((cx) => cx.val(price) * cx.val(qty));
      const label = c.compute((cx) => "$" + cx.val(total));
      c.effect(label, (v) => { seen.push(v); });
      batch(() => {
        c.set(qty, 2);
        c.set(history, (h) => h.concat([label.get()]));
        c.set(price, 20);
      });
      expect(history.get()).toEqual(["$10"]);
      expect(label.get()).toBe("$40");
      expect(seen).toEqual(["$10", "$40"]);
    });

    test("a compute an updater pulls between two writes of one signal catches the second write", () => {
      const s = signal(0), log = signal([]);
      const dbl = c.compute((cx) => cx.val(s) * 2);
      const seen = [];
      c.effect((cx) => { seen.push(cx.val(dbl)); });
      batch(() => {
        c.set(s, 7);
        c.set(log, (l) => l.concat([dbl.get()]));
        c.set(s, 5);
      });
      expect(log.get()).toEqual([0]);
      expect(dbl.get()).toBe(10);
      expect(seen).toEqual([0, 10]);
    });
  });
});

import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";

describe("c.equal()", () => {
  describe("c.equal() / c.equal(true) — suppress notification", () => {
    test("clamped value suppresses when result unchanged", () => {
      const s1 = c.signal(5);
      let runs = 0;
      const c1 = c.compute((cx, prev) => {
        let val = cx.get(s1);
        let clamped = Math.min(val, 10);
        /** Tell anod: treat as equal if clamped didn't change. */
        cx.equal(clamped === prev);
        return clamped;
      }, 5);
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);
      expect(c.peek(c1)).toBe(5);

      /** 5 → 8: clamped changes → effect runs. */
      c.set(s1, 8);
      expect(c.peek(c1)).toBe(8);
      expect(runs).toBe(2);

      /** 8 → 15: clamped becomes 10, different from 8 → runs. */
      c.set(s1, 15);
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(3);

      /** 15 → 20: clamped stays 10, equal(true) → suppressed. */
      c.set(s1, 20);
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(3);

      /** 20 → 3: clamped becomes 3, different → runs. */
      c.set(s1, 3);
      expect(c.peek(c1)).toBe(3);
      expect(runs).toBe(4);
    });

    test("c.equal() with no argument defaults to true (always suppress)", () => {
      const s1 = c.signal(1);
      let runs = 0;
      const c1 = c.compute((cx) => {
        let val = cx.get(s1);
        /** Always declare equal — downstream never re-runs. */
        cx.equal();
        return val;
      });
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);

      c.set(s1, 2);
      expect(c.peek(c1)).toBe(2);
      /** Effect did NOT re-run: equal() suppressed notification. */
      expect(runs).toBe(1);

      c.set(s1, 3);
      expect(c.peek(c1)).toBe(3);
      expect(runs).toBe(1);
    });

    test("deep equality via user comparison", () => {
      const s1 = c.signal({ x: 1, y: 2 });
      let runs = 0;
      const c1 = c.compute<{ x: number; y: number }>((cx, prev) => {
        let obj = cx.get(s1);
        if (prev !== void 0) {
          cx.equal(prev.x === obj.x && prev.y === obj.y);
        }
        return obj;
      });
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);

      /** Same shape, different reference → equal(true) suppresses. */
      c.set(s1, { x: 1, y: 2 });
      c.peek(c1);
      expect(runs).toBe(1);

      /** Different shape → equal(false) → effect runs. */
      c.set(s1, { x: 1, y: 3 });
      c.peek(c1);
      expect(runs).toBe(2);
    });

    test("bound compute with equal suppression", () => {
      const s1 = c.signal(5);
      let runs = 0;
      const c1 = c.compute(s1, (val, cx, prev) => {
        let clamped = Math.min(val, 10);
        cx.equal(clamped === prev);
        return clamped;
      }, 5);
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);

      c.set(s1, 15);
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(2);

      /** Stays clamped at 10 → suppressed. */
      c.set(s1, 20);
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(2);
    });
  });

  describe("c.equal(false) — force notification", () => {
    test("forces downstream update even when value is the same", () => {
      const s1 = c.signal(1);
      let runs = 0;
      const c1 = c.compute((cx) => {
        cx.get(s1);
        /** Always force — downstream re-runs on every evaluation. */
        cx.equal(false);
        return 42;
      });
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);

      /** Value stays 42 but equal(false) forces notification. */
      c.set(s1, 2);
      expect(c.peek(c1)).toBe(42);
      expect(runs).toBe(2);

      c.set(s1, 3);
      expect(c.peek(c1)).toBe(42);
      expect(runs).toBe(3);
    });

    test("re-runs a compute below, and stops there when that compute's value is unchanged", () => {
      const s1 = c.signal(1);
      const c1 = c.compute((cx) => {
        cx.get(s1);
        cx.equal(false);
        return 42;
      });
      let midRuns = 0;
      const mid = c.compute((cx) => {
        midRuns++;
        return cx.get(c1) > 0;
      });
      let direct = 0;
      let viaMid = 0;
      c.effect((cx) => { cx.get(c1); direct++; });
      c.effect((cx) => { cx.get(mid); viaMid++; });
      c.set(s1, 2);
      expect(direct).toBe(2);
      expect(midRuns).toBe(2);
      /** mid is still true: the effect over it stays idle. */
      expect(viaMid).toBe(1);
    });
  });

  describe("equal is per-run", () => {
    test("equal flag is cleared between runs", () => {
      const s1 = c.signal(1);
      let runs = 0;
      const c1 = c.compute((cx, prev) => {
        let val = cx.get(s1);
        /** Only suppress when value is even. */
        if (val % 2 === 0) {
          cx.equal();
        }
        return val;
      });
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);

      /** 1 → 2: even, equal() called → suppressed. */
      c.set(s1, 2);
      expect(c.peek(c1)).toBe(2);
      expect(runs).toBe(1);

      /** 2 → 3: odd, no equal() → notifies. */
      c.set(s1, 3);
      expect(c.peek(c1)).toBe(3);
      expect(runs).toBe(2);

      /** 3 → 4: even, equal() called → suppressed. */
      c.set(s1, 4);
      expect(c.peek(c1)).toBe(4);
      expect(runs).toBe(2);
    });

    test("equal(false) is cleared between runs", () => {
      const s1 = c.signal(1);
      let runs = 0;
      const c1 = c.compute((cx) => {
        /** Only force when the input is odd. */
        if (cx.get(s1) % 2 === 1) {
          cx.equal(false);
        }
        return 42;
      });
      c.effect(c1, () => { runs++; });
      expect(runs).toBe(1);

      /** Even, no equal(false), 42 again → suppressed. */
      c.set(s1, 2);
      expect(c.peek(c1)).toBe(42);
      expect(runs).toBe(1);

      /** Odd: equal(false) forces it. */
      c.set(s1, 3);
      expect(c.peek(c1)).toBe(42);
      expect(runs).toBe(2);

      c.set(s1, 4);
      expect(c.peek(c1)).toBe(42);
      expect(runs).toBe(2);
    });

    test("equal(false) in a step is cleared for the next run", async () => {
      const settle = () => Promise.resolve().then(() => {}).then(() => {});
      const s1 = c.signal(1);
      /**
       * Odd inputs settle async, after equal(false); even ones return
       * at once. equal(false) makes the async settle a change of value,
       * so the leak would show on the sync run after it.
       */
      const t = c.task((cx) => {
        if (cx.get(s1) % 2 === 1) {
          cx.suspend(Promise.resolve(), () => {
            cx.equal(false);
            return 42;
          });
          return;
        }
        return 42;
      });
      await settle();
      let runs = 0;
      c.effect((cx) => {
        cx.get(t);
        runs++;
      });
      expect(runs).toBe(1);

      c.set(s1, 3);
      c.peek(t);
      await settle();
      /** A reader of the value isn't told the load started; it is told
       *  of the settle, which equal(false) counts as a change. */
      expect(runs).toBe(2);

      /** Sync, and 42 again: equal(false) from the last run is gone. */
      c.set(s1, 4);
      c.peek(t);
      expect(runs).toBe(2);
    });

  });

  describe("an async settle", () => {
    test("c.equal(true) in a step still ends the loading its readers saw", async () => {
      const settle = async () => {
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      };
      /** A reader of c.loading() runs again when the load ends, whatever c.equal() says of the value. */
      const id = c.signal(1);
      const t = c.task<{ name: string }>((cx, prev) => {
        cx.get(id);
        return cx.suspend(Promise.resolve({ name: "same" }), (data) => {
          cx.equal(prev !== void 0 && prev.name === data.name);
          return data;
        });
      });
      await settle();
      const seen: boolean[] = [];
      c.effect((cx) => { seen.push(cx.loading(t)); });
      c.set(id, 2);
      c.peek(t);
      await settle();
      expect(seen).toEqual([false, true, false]);
    });
  });

  describe("other kinds of compute", () => {
    test("c.equal(false) on a bound compute tells readers on every run", () => {
      const s1 = c.signal(1);
      let runs = 0;
      const c1 = c.compute(s1, (v, cx) => {
        cx.equal(false);
        return v > 0;
      });
      c.effect(c1, () => { runs++; });
      c.set(s1, 2);
      c.set(s1, 3);
      expect(runs).toBe(3);
    });

    test("c.equal(true) on an EAGER compute cuts its readers off", () => {
      const s1 = c.signal(1);
      let runs = 0;
      let eruns = 0;
      const c1 = c.compute((cx) => {
        eruns++;
        cx.equal(true);
        return cx.get(s1);
      }, void 0, Mode.Eager);
      c.effect((cx) => { cx.get(c1); runs++; });
      c.set(s1, 2);
      c.set(s1, 3);
      expect(eruns).toBe(3);
      expect(runs).toBe(1);
      expect(c.peek(c1)).toBe(3);
    });
  });

  describe("an error is never equal", () => {
    test("a compute leaving the error state tells its readers, even when it calls c.equal(true)", () => {
      const s1 = c.signal(1);
      const log: (string | number)[] = [];
      const c1 = c.compute((cx) => {
        const v = cx.get(s1);
        if (v < 0) {
          throw "neg";
        }
        cx.equal(v < 10);
        return v;
      });
      c.effect((cx) => { log.push(cx.error(c1) ? "err" : cx.get(c1)); });
      c.set(s1, -1);
      c.set(s1, 5);
      expect(c.peek(c1)).toBe(5);
      expect(log).toEqual([1, "err", 5]);
    });

    test("a compute entering the error state tells its readers, even when it calls c.equal(true)", () => {
      const s1 = c.signal(1);
      const log: (string | number)[] = [];
      const c1 = c.compute((cx) => {
        cx.equal(true);
        const v = cx.get(s1);
        if (v < 0) {
          throw "neg";
        }
        return v;
      });
      c.effect((cx) => { log.push(cx.error(c1) ? "err" : cx.get(c1)); });
      c.set(s1, -1);
      expect(log).toEqual([1, "err"]);
    });
  });
});

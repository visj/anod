import { describe, test, expect } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Compute } from "#anod";

/* c.touch(s, fn): changes a value in place, and notifies. fn runs     */
/* when the touch lands, as a write's updater does: at once outside any */
/* run, and in a run when its writes land, on the value the writes      */
/* queued before it left. What it returns is ignored.                   */
/* -------------------------------------------------------------------- */

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("c.touch(s, fn)", () => {
  test("changes the value in place, keeps the object, and notifies", () => {
    const obj = { x: 1 };
    const m = c.signal(obj);
    let runs = 0;
    let seen;
    c.effect(m, (val) => {
      runs++;
      seen = val.x;
    });
    c.touch(m, (o) => {
      o.x = 42;
    });
    expect(runs).toBe(2);
    expect(seen).toBe(42);
    expect(c.peek(m)).toBe(obj);
  });

  test("what fn returns is ignored", () => {
    const obj = { x: 1 };
    const m = c.signal(obj);
    c.touch(m, () => ({ x: 2 }));
    expect(c.peek(m)).toBe(obj);
  });

  test("a write of the same object does not notify: that is what touch is for", () => {
    const list = c.signal([] as string[]);
    let runs = 0;
    c.effect(list, () => { runs++; });
    const arr = c.peek(list);
    arr.push("a");
    c.set(list, arr);
    expect(runs).toBe(1);
    c.touch(list, (l) => { l.push("b"); });
    expect(runs).toBe(2);
    expect(c.peek(list)).toEqual(["a", "b"]);
  });

  test("in a run, fn gets the value a write queued before it left", () => {
    const first = { a: 0 };
    const next = { a: 0 };
    const m = c.signal(first);
    const s = c.signal(0);
    const seen: { a: number; }[] = [];
    c.effect(m, (val) => { seen.push(val); });
    c.effect(s, (v, c) => {
      if (v === 1) {
        c.set(m, next);
        c.touch(m, (o) => { o.a = 1; });
      }
    });
    c.set(s, 1);
    expect(c.peek(m)).toBe(next);
    expect(next.a).toBe(1);
    expect(first.a).toBe(0);
    expect(seen).toEqual([first, next]);
  });

  test("in a run, fn runs when the tick's writes land: no run in the tick sees the change", () => {
    const list = c.signal([1, 2, 3]);
    const s = c.signal(0);
    const log: string[] = [];
    c.effect(list, (l) => { log.push("reader " + l.join(",")); });
    c.effect(s, (v, c) => {
      if (v === 1) {
        c.touch(list, (l) => { l.pop(); log.push("fn"); });
        log.push("writer after " + c.peek(list).join(","));
      }
    });
    c.effect(s, (v, c) => {
      if (v === 1) {
        log.push("sibling " + c.peek(list).join(","));
      }
    });
    log.length = 0;
    c.set(s, 1);
    /** Changed 2026-11-30: fn ran at the call, and the writer and its sibling saw [1, 2]. */
    expect(log).toEqual(["writer after 1,2,3", "sibling 1,2,3", "fn", "reader 1,2"]);
  });

  test("in a run, a fn that throws loses its own touch: the flush throws, and no reader runs", () => {
    const m = c.signal({ n: 0 });
    const s = c.signal(0);
    let runs = 0;
    c.effect(m, () => { runs++; });
    c.effect(s, (v, c) => {
      if (v === 1) {
        c.touch(m, () => { throw new Error("fn"); });
      }
    });
    expect(() => c.set(s, 1)).toThrow();
    expect(runs).toBe(1);
  });

  test("a fn that is not a function is ignored", () => {
    const m = c.signal({ n: 0 });
    let runs = 0;
    c.effect(m, () => { runs++; });
    c.batch(() => {
      // @ts-expect-error: deliberate misuse, masked rather than thrown
      c.touch(m, 5);
    });
    expect(runs).toBe(2);
  });

  test("two in one batch both change the value, and readers run once", () => {
    const obj = { n: 0 };
    const m = c.signal(obj);
    let runs = 0;
    let seen;
    c.effect(m, (val) => {
      runs++;
      seen = val.n;
    });
    c.batch(() => {
      c.touch(m, (o) => { o.n++; });
      c.touch(m, (o) => { o.n++; });
    });
    expect(runs).toBe(2);
    expect(seen).toBe(2);
    expect(c.peek(m)).toBe(obj);
  });

  test("in a step, it lands when the step ends", async () => {
    const list = c.signal([] as number[]);
    const seen: number[] = [];
    const r = c.root((r) => {
      r.effect(list, (l) => { seen.push(l.length); });
      r.spawn((c) => {
        c.suspend(Promise.resolve(), () => {
          c.touch(list, (l) => { l.push(1); });
          c.touch(list, (l) => { l.push(2); });
        });
      });
    });
    await tick();
    expect(c.peek(list)).toEqual([1, 2]);
    expect(seen).toEqual([0, 2]);
    c.dispose(r);
  });

  test("a compute that returns the same object stops the change, unless it calls c.equal(false)", () => {
    const m = c.signal({ n: 0 });
    const same = c.compute((c) => c.get(m));
    const forced = c.compute((c) => {
      c.equal(false);
      return c.get(m);
    });
    const seen: string[] = [];
    c.effect(same, (o) => { seen.push("same " + o.n); });
    c.effect(forced, (o) => { seen.push("forced " + o.n); });
    c.touch(m, (o) => { o.n = 1; });
    expect(seen).toEqual(["same 0", "forced 0", "forced 1"]);
  });

  test("on a compute that is out of date, fn gets its new value", () => {
    const s = c.signal(1);
    const list = c.compute((c) => [c.get(s)]);
    c.set(s, 2);
    let got;
    c.touch(list, (l) => {
      got = l.slice();
      l.push(3);
    });
    expect(got).toEqual([2]);
    expect(c.peek(list)).toEqual([2, 3]);
  });

  test("a post's touch takes no fn: a failed post can't take back a change made in place", () => {
    const m = c.signal({ n: 0 });
    let runs = 0;
    c.effect(m, () => { runs++; });
    const ch = c.channel(0);
    let called = false;
    c.post(ch, (pc) => {
      // @ts-expect-error: a post's touch() takes no fn; this pins that one is never called
      pc.touch(m, () => { called = true; });
    });
    expect(called).toBe(false);
    expect(runs).toBe(2);
  });
});

/* c.touch(compute, fn): a write, as c.set(compute, updater) is, whose  */
/* updater changes the value in place. A failed compute gives fn the    */
/* value it had before it failed, and the touch replaces the error.     */
/* -------------------------------------------------------------------- */

describe("c.touch(compute, fn)", () => {
  /** A compute over s that fails while s is 1. */
  function failing() {
    const s = c.signal(0);
    const prevs: (number[] | undefined)[] = [];
    const d = c.compute<number[]>((c, prev) => {
      prevs.push(prev && prev.slice());
      const v = c.get(s);
      if (v === 1) {
        throw new Error("boom");
      }
      return [v];
    });
    return { s, d, prevs };
  }

  test("on a failed compute, fn gets the value it had before, and the error is replaced", () => {
    const { s, d, prevs } = failing();
    const before = c.peek(d);
    c.set(s, 1);
    c.peek(d);
    expect(d.is(Status.Error)).toBe(true);
    let got;
    c.touch(d, (l) => {
      got = l;
      l.push(5);
    });
    expect(got).toBe(before);
    expect(d.is(Status.Error)).toBe(false);
    expect(c.peek(d)).toBe(before);
    expect(c.peek(d)).toEqual([0, 5]);
    c.set(s, 2);
    expect(c.peek(d)).toEqual([2]);
    expect(prevs).toEqual([void 0, [0], [0, 5]]);
  });

  test("its readers run again, and no longer fail", () => {
    const { s, d } = failing();
    const seen: string[] = [];
    c.effect((c) => {
      const err = c.error(d);
      seen.push(err ? "error" : c.get(d).join(","));
    });
    c.set(s, 1);
    c.peek(d);
    c.touch(d, (l) => { l.push(5); });
    expect(seen).toEqual(["0", "error", "0,5"]);
  });

  test("queued from a run, it lands on the value it had before, and replaces the error", () => {
    const { s, d } = failing();
    const before = c.peek(d);
    const go = c.signal(false);
    c.set(s, 1);
    c.peek(d);
    c.effect(go, (v, c) => {
      if (v) {
        c.touch(d, (l) => { l.push(5); });
      }
    });
    c.set(go, true);
    expect(d.is(Status.Error)).toBe(false);
    expect(c.peek(d)).toBe(before);
    expect(c.peek(d)).toEqual([0, 5]);
  });

  test("queued from a run, a compute out of date runs first: fn changes what it derives now", () => {
    const s = c.signal(1);
    const list = c.compute((c) => [c.get(s)]);
    c.peek(list);
    c.set(s, 2);
    const go = c.signal(false);
    c.effect(go, (v, c) => {
      if (v) {
        c.touch(list, (l) => { l.push(3); });
      }
    });
    c.set(go, true);
    expect(c.peek(list)).toEqual([2, 3]);
  });

  test("a fn that throws changes nothing: the error stays", () => {
    const { s, d } = failing();
    c.set(s, 1);
    c.peek(d);
    expect(() => c.touch(d, () => { throw new Error("fn"); })).toThrow("fn");
    expect(d.is(Status.Error)).toBe(true);
  });

  test("without fn, a failed compute keeps its error: nothing was written", () => {
    const { s, d } = failing();
    c.set(s, 1);
    c.peek(d);
    let runs = 0;
    c.effect((c) => {
      c.error(d);
      runs++;
    });
    c.touch(d);
    expect(runs).toBe(2);
    expect(d.is(Status.Error)).toBe(true);
  });

  test("fn may dispose the compute's owner", () => {
    let comp!: Compute<{ n: number; }>;
    const r = c.root((r) => { comp = r.compute(() => ({ n: 1 })); });
    expect(() => c.touch(comp, () => c.dispose(r))).not.toThrow();
    expect(comp.is(Status.Disposed)).toBe(true);
    expect(() => c.touch(comp)).toThrow();
  });

  test("on a lazy compute that never ran, it runs first, in a batch too", () => {
    const s = c.signal(1);
    for (const batched of [false, true]) {
      let runs = 0;
      const m = c.compute((c) => {
        runs++;
        return { v: c.get(s) };
      }, void 0, Mode.Lazy);
      let got = -1;
      const touch = () => c.touch(m, (o) => {
        got = o.v;
        o.v = 7;
      });
      if (batched) {
        c.batch(touch);
      } else {
        touch();
      }
      expect([runs, got, (c.peek(m) as { v: number }).v]).toEqual([1, 1, 7]);
    }
  });

  test("a run that brings it up to date and disposes it: fn is not called, and nothing throws", () => {
    const s = c.signal(0);
    let ran = false;
    const m: Compute<{ v: number }> = c.compute((c) => {
      if (c.get(s) > 0) {
        c.dispose(m);
      }
      return { v: 1 };
    });
    c.set(s, 1);
    expect(() => c.touch(m, () => (ran = true))).not.toThrow();
    expect(ran).toBe(false);
    expect(m.is(Status.Disposed)).toBe(true);
  });
});

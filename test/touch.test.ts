import { describe, test, expect } from "#test-runner";
import { c } from "#anod";
import type { Compute } from "#anod";

describe("c.touch()", () => {
  test("notifies subscribers without changing the value", () => {
    const obj = { x: 1 };
    const s = c.signal(obj);
    let runs = 0;
    c.effect(s, () => { runs++; });
    expect(runs).toBe(1);

    /** Mutate in place, then notify. */
    obj.x = 2;
    c.touch(s);
    expect(runs).toBe(2);
    expect(c.peek(s).x).toBe(2);
  });

  test("notify from inside effect schedules to drain queue", () => {
    const s1 = c.signal(0);
    const s2 = c.signal({ count: 0 });
    let observed: number[] = [];

    c.effect((cx) => {
      observed.push(cx.get(s2).count);
    });

    /** Another effect mutates s2 when s1 changes. */
    c.effect(s1, (val, c) => {
      if (val > 0) {
        c.peek(s2).count++;
        c.touch(s2);
      }
    });

    expect(observed).toEqual([0]);
    c.set(s1, 1);
    expect(observed).toEqual([0, 1]);
    c.set(s1, 2);
    expect(observed).toEqual([0, 1, 2]);
  });

  test("notify on compute triggers downstream", () => {
    const s1 = c.signal(1);
    const c1 = c.compute((cx) => {
      return { value: cx.get(s1) };
    });
    let runs = 0;
    c.effect(c1, () => { runs++; });
    expect(runs).toBe(1);

    /** Notify manually — downstream re-evaluates. */
    c.touch(c1);
    expect(runs).toBe(2);
  });

  test("notify on a disposed compute throws", () => {
    let cm!: Compute<number>;
    const r = c.root((r) => {
      cm = r.compute(() => 1);
    });
    c.dispose(r);
    expect(() => c.touch(cm)).toThrow();
  });

  test("every reader of the signal runs; a compute over it tells its readers only if its value changes", () => {
    const s = c.signal(1);
    let direct = 0, cruns = 0, behind = 0;
    const d = c.compute(s, (v) => { cruns++; return v > 0; });
    c.effect(s, () => { direct++; });
    c.effect(d, () => { behind++; });
    c.touch(s);
    expect([direct, cruns, behind]).toEqual([2, 2, 1]);
  });

  test("notify() twice in a batch runs readers once", () => {
    const s = c.signal({ n: 1 });
    let runs = 0;
    c.effect(s, () => { runs++; });
    c.batch(() => {
      c.peek(s).n = 2;
      c.touch(s);
      c.touch(s);
    });
    expect(runs).toBe(2);
  });

  test("notify() of a stale compute in a batch: readers see its new value once", () => {
    const s = c.signal(1);
    const seen: number[] = [];
    const d = c.compute((cx) => cx.get(s) * 2);
    const e = c.compute((cx) => cx.get(d) + 1);
    c.effect((cx) => { seen.push(cx.get(e)); });
    c.batch(() => {
      c.set(s, 5);
      c.touch(d);
    });
    expect(seen).toEqual([3, 11]);
  });

  test("a compute pulled between two notify() calls in a batch catches the second", () => {
    const s = c.signal({ n: 0 }), log = c.signal([] as unknown[]), other = c.signal(0);
    const dbl = c.compute((cx) => cx.get(s).n * 2);
    c.batch(() => {
      c.touch(s);
      c.set(log, (l) => l.concat([c.peek(dbl)]));
      c.set(other, () => {
        c.peek(s).n = 5;
        return 1;
      });
      c.touch(s);
    });
    expect(c.peek(log)).toEqual([0]);
    expect(c.peek(dbl)).toBe(10);
  });

  test("c.touch() from an updater as it lands reaches subscribers", () => {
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

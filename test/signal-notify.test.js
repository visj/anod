import { describe, test, expect } from "#test-runner";
import { signal, root, batch, c } from "#anod";

describe("signal.notify()", () => {
  test("notifies subscribers without changing the value", () => {
    const obj = { x: 1 };
    const s = signal(obj);
    let runs = 0;
    c.effect(s, () => { runs++; });
    expect(runs).toBe(1);

    /** Mutate in place, then notify. */
    obj.x = 2;
    s.notify();
    expect(runs).toBe(2);
    expect(s.get().x).toBe(2);
  });

  test("notify from inside effect schedules to drain queue", () => {
    const s1 = signal(0);
    const s2 = signal({ count: 0 });
    let observed = [];

    c.effect((cx) => {
      observed.push(cx.val(s2).count);
    });

    /** Another effect mutates s2 when s1 changes. */
    c.effect(s1, (val) => {
      if (val > 0) {
        s2.get().count++;
        s2.notify();
      }
    });

    expect(observed).toEqual([0]);
    c.set(s1, 1);
    expect(observed).toEqual([0, 1]);
    c.set(s1, 2);
    expect(observed).toEqual([0, 1, 2]);
  });

  test("notify on compute triggers downstream", () => {
    const s1 = signal(1);
    const c1 = c.compute((cx) => {
      return { value: cx.val(s1) };
    });
    let runs = 0;
    c.effect(c1, () => { runs++; });
    expect(runs).toBe(1);

    /** Notify manually — downstream re-evaluates. */
    c1.notify();
    expect(runs).toBe(2);
  });

  test("notify on a disposed compute throws", () => {
    let cm;
    const r = root((r) => {
      cm = r.compute(() => 1);
    });
    r.dispose();
    expect(() => cm.notify()).toThrow();
  });

  test("every reader of the signal runs; a compute over it tells its readers only if its value changes", () => {
    const s = signal(1);
    let direct = 0, cruns = 0, behind = 0;
    const d = c.compute(s, (v) => { cruns++; return v > 0; });
    c.effect(s, () => { direct++; });
    c.effect(d, () => { behind++; });
    s.notify();
    expect([direct, cruns, behind]).toEqual([2, 2, 1]);
  });

  test("notify() twice in a batch runs readers once", () => {
    const s = signal({ n: 1 });
    let runs = 0;
    c.effect(s, () => { runs++; });
    batch(() => {
      s.get().n = 2;
      s.notify();
      s.notify();
    });
    expect(runs).toBe(2);
  });

  test("notify() of a stale compute in a batch: readers see its new value once", () => {
    const s = signal(1);
    const seen = [];
    const d = c.compute((cx) => cx.val(s) * 2);
    const e = c.compute((cx) => cx.val(d) + 1);
    c.effect((cx) => { seen.push(cx.val(e)); });
    batch(() => {
      c.set(s, 5);
      d.notify();
    });
    expect(seen).toEqual([3, 11]);
  });

  test("a compute pulled between two notify() calls in a batch catches the second", () => {
    const s = signal({ n: 0 }), log = signal([]), other = signal(0);
    const dbl = c.compute((cx) => cx.val(s).n * 2);
    batch(() => {
      s.notify();
      c.set(log, (l) => l.concat([dbl.get()]));
      c.set(other, () => {
        s.get().n = 5;
        return 1;
      });
      s.notify();
    });
    expect(log.get()).toEqual([0]);
    expect(dbl.get()).toBe(10);
  });
});

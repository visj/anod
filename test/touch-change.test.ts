import { describe, test, expect } from "#test-runner";
import { c } from "#anod";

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

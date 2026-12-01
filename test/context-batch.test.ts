import { describe, test, expect, DEV } from "#test-runner";
import { c, Status } from "#anod";
import type { ComputeReader, EffectReader, RootContext, SpawnReader } from "#anod";

/* c.batch(fn) is on every context: fn gets that context, and what it   */
/* writes lands together. A disposed compute's, effect's or root's      */
/* context has ended, as an ended task's or spawn's has in the          */
/* development build: from outside a run, its writes throw.             */
/* -------------------------------------------------------------------- */

const ENDED = "Cannot use the context of a run that has ended";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("c.batch(fn)", () => {
  test("on the global c, writes land together, and it returns what fn returns", () => {
    const a = c.signal(1);
    const b = c.signal(1);
    const seen: number[] = [];
    c.effect((c) => { seen.push(c.get(a) + c.get(b)); });
    const out = c.batch((cx) => {
      expect(cx).toBe(c);
      c.set(a, 2);
      c.set(b, 2);
      return "done";
    });
    expect(out).toBe("done");
    expect(seen).toEqual([2, 4]);
  });

  test("a listener's batch through an effect's c is one transaction, and fn gets that c", () => {
    const a = c.signal(1);
    const b = c.signal(1);
    const seen: number[] = [];
    let listener!: () => void;
    const r = c.root((r) => {
      r.effect((c) => { seen.push(c.get(a) + c.get(b)); });
      r.effect((c) => {
        listener = () => c.batch((cx) => {
          expect(cx).toBe(c);
          cx.set(a, 2);
          cx.set(b, 2);
        });
      });
    });
    listener();
    expect(seen).toEqual([2, 4]);
    c.dispose(r);
  });

  test("in a run it just runs fn: the run's writes land together anyway", () => {
    const a = c.signal(0);
    const b = c.signal(0);
    const s = c.signal(0);
    const seen: number[][] = [];
    c.effect((c) => { seen.push([c.get(a), c.get(b)]); });
    c.effect(s, (v, cx) => {
      if (v === 1) {
        cx.batch((cx) => { cx.set(a, 1); });
        cx.set(b, 1);
      }
    });
    c.set(s, 1);
    expect(seen).toEqual([[0, 0], [1, 1]]);
  });

  test("in a step, its writes land with the step's", async () => {
    const a = c.signal(0);
    const b = c.signal(0);
    const seen: number[][] = [];
    const r = c.root((r) => {
      r.effect((c) => { seen.push([c.get(a), c.get(b)]); });
      r.spawn((c) => {
        c.suspend(Promise.resolve(), () => {
          c.batch((c) => { c.set(a, 1); });
          c.set(b, 1);
        });
      });
    });
    await tick();
    expect(seen).toEqual([[0, 0], [1, 1]]);
    c.dispose(r);
  });

  test("a fn that throws in a step: the writes it made before the throw land with the step", async () => {
    const a = c.signal(0);
    const seen: number[] = [];
    const r = c.root((r) => {
      r.effect((c) => { seen.push(c.get(a)); });
      r.spawn((c) => {
        c.suspend(Promise.resolve(), () => {
          try {
            c.batch((c) => { c.set(a, 1); throw new Error("x"); });
          } catch (e) { }
        });
      });
    });
    await tick();
    expect(seen).toEqual([0, 1]);
    c.dispose(r);
  });

  /** In production a spawn's c is the node, which lives on: its batch is
   *  the global c's. */
  test("on an ended spawn's c, it throws and fn never runs in the development build", async () => {
    const s = c.signal(0);
    let old!: SpawnReader;
    const sp = c.spawn((c) => {
      c.get(s);
      if (old === void 0) {
        // oxlint-disable-next-line anod/no-context-escape -- what an ended context does
        old = c;
      }
    });
    c.set(s, 1);
    let ran = false;
    let threw = "";
    try {
      old.batch(() => { ran = true; });
    } catch (err) {
      threw = (err as Error).message;
    }
    expect([threw, ran]).toEqual(DEV ? [ENDED, false] : ["", true]);
    c.dispose(sp);
  });

  test("in a post, fn gets the post's c, and its writes are the post's", () => {
    const t = c.channel(0);
    let same = false;
    c.post(t, (pc) => {
      pc.batch((cx) => {
        same = cx === pc;
        cx.set(t, 1);
      });
      expect(same).toBe(true);
    });
    expect(c.peek(t)).toBe(1);
  });
});

describe("a disposed node's context", () => {
  test("an effect's c throws on set, touch and batch from outside a run", () => {
    const s = c.signal(0);
    let ctx!: EffectReader;
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
    const e = c.effect((c) => { ctx = c; });
    c.dispose(e);
    let ran = false;
    expect(() => ctx.set(s, 1)).toThrow(ENDED);
    expect(() => ctx.touch(s)).toThrow(ENDED);
    expect(() => ctx.batch(() => { ran = true; })).toThrow(ENDED);
    expect(ran).toBe(false);
    expect(c.peek(s)).toBe(0);
    expect(ctx.peek(s)).toBe(0);
  });

  test("a compute's c throws on set from outside a run", () => {
    const s = c.signal(0);
    let ctx!: ComputeReader;
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
    const k = c.compute((c) => { ctx = c; return 1; });
    c.dispose(k);
    expect(() => ctx.set(s, 1)).toThrow(ENDED);
  });

  test("a root's c throws on set, touch and batch from outside a run", () => {
    const s = c.signal(0);
    let ctx!: RootContext;
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
    const r = c.root((r) => { ctx = r; });
    c.dispose(r);
    expect(() => ctx.set(s, 1)).toThrow(ENDED);
    expect(() => ctx.touch(s)).toThrow(ENDED);
    expect(() => ctx.batch(() => {})).toThrow(ENDED);
  });

  test("a compute's c writes inside another node's run, and throws on set, batch and touch from outside one", () => {
    const s = c.signal(0);
    const t = c.signal(0);
    let cc!: ComputeReader;
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
    const comp = c.compute((c) => { cc = c; return c.get(s); });
    c.dispose(comp);
    const inside: unknown[] = [];
    const e = c.effect((c) => {
      c.get(s);
      // oxlint-disable-next-line anod/no-outer-context -- what a disposed node's kept context does
      inside.push(cc.set(t, 1));
      // oxlint-disable-next-line anod/no-outer-context -- what a disposed node's kept context does
      inside.push(cc.batch(() => 2));
    });
    expect(inside).toEqual([void 0, 2]);
    expect(c.peek(t)).toBe(1);
    expect(() => cc.set(t, 2)).toThrow(ENDED);
    expect(() => cc.batch(() => 3)).toThrow(ENDED);
    expect(() => cc.touch(t)).toThrow(ENDED);
    expect(c.peek(t)).toBe(1);
    c.dispose(e);
  });

  test("a root's or an effect's c.post() throws, and fn never runs", () => {
    const t = c.channel(1);
    let rc!: RootContext, ec!: EffectReader;
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
    const r = c.root((c) => { rc = c; });
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
    const e = c.effect((c) => { ec = c; });
    c.dispose(r);
    c.dispose(e);
    let ran = 0;
    expect(() => rc.post(t, (c) => { ran++; c.set(t, 2); })).toThrow(ENDED);
    expect(() => ec.post(t, (c) => { ran++; c.set(t, 3); })).toThrow(ENDED);
    expect(ran).toBe(0);
    expect(c.peek(t)).toBe(1);
    expect(t.is(Status.Loading)).toBe(false);
  });

  test("a root disposed from its own cleanup: the cleanup still writes, and the root's c has ended after", () => {
    const s = c.signal(0);
    let rc!: RootContext;
    const r = c.root((r) => {
      // oxlint-disable-next-line anod/no-context-escape -- what a disposed node's kept context does
      rc = r;
      r.cleanup(() => {
        r.dispose(r);
        r.set(s, 1);
      });
    });
    c.dispose(r);
    expect(c.peek(s)).toBe(1);
    expect(() => rc.batch(() => 1)).toThrow(ENDED);
  });

  test("cleanups that run during the disposal still write through it", () => {
    const s = c.signal(0);
    const r = c.root((r) => {
      r.cleanup(() => { r.set(s, (n) => n + 1); });
      r.effect((c) => {
        c.cleanup(() => { c.set(s, (n) => n + 10); });
      });
    });
    c.dispose(r);
    expect(c.peek(s)).toBe(11);
  });

  test("a live effect's listener still writes", () => {
    const s = c.signal(0);
    let listener!: () => void;
    const r = c.root((r) => {
      r.effect((c) => { listener = () => c.set(s, 1); });
    });
    listener();
    expect(c.peek(s)).toBe(1);
    c.dispose(r);
  });
});

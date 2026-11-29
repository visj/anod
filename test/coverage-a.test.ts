import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";

/** Branches only reached by unusual graphs. */

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);
const never = () => new Promise(() => {});

function deferred() {
  let resolve!: (value?: any) => void, reject!: (error?: any) => void;
  const promise = new Promise<any>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function message(err: any) {
  const e = err !== null && typeof err === "object" && err.error !== void 0 ? err.error : err;
  return e instanceof Error ? e.message : String(e);
}

describe("a walk that loops around a linked cycle", () => {
  test("a pending-only cycle linked by a task's continuation is reported at the walk's depth check, not descended forever", async () => {
    const s = c.signal(0);
    /** Recomputes to the same value: what reads it only checks, never re-runs. */
    const k = c.compute((cx) => (cx.get(s), 1));
    let b: any;
    /** A's step waits on b, which already read A: the link closes
     *  with neither node running, and A never settles to change it. */
    const a = c.task((cx) => {
      cx.get(k);
      cx.suspend(tick(), () => {
        cx.suspend(b, () => {
          cx.suspend(never(), () => { });
        });
      });
    });
    b = c.compute((cx) => (cx.loading(a), 1));
    const errors: any[] = [];
    const seen: any[] = [];
    const r = c.root((r) => {
      r.recover((err) => { errors.push(message(err)); });
      r.effect((cx) => { seen.push(cx.get(b)); });
    });
    await settle();
    expect(seen).toEqual([1]);
    /** k, a and b are pending: the check of b descends a, b, a, ... */
    c.set(s, 1);
    expect(errors).toEqual(["Cycle detected"]);
    let thrown = null;
    try {
      c.peek(b);
    } catch (err) {
      thrown = message(err);
    }
    expect(thrown).toBe("Cycle detected");
    /** The walk unwound its stack: an unrelated chain still updates. */
    const x = c.signal(1);
    const y = c.compute((cx) => cx.get(x) * 2);
    expect(c.peek(y)).toBe(2);
    c.set(x, 2);
    expect(c.peek(y)).toBe(4);
    c.dispose(r);
  });
});

describe("a queued write to a node that is torn down before it lands", () => {
  for (const kind of ["compute", "task"]) {
    test(`a ${kind} frozen by a disposal that waits for a shield keeps its last value, and drops the write`, async () => {
      const d = deferred();
      let w: any;
      const seen: any[] = [];
      const r = c.root((r) => {
        r.spawn((cx) => {
          w = kind === "task" ? cx.task(() => Promise.resolve(0)) : cx.compute(() => 0);
          cx.effect((cx) => { seen.push(cx.loading(w) ? "loading" : cx.get(w)); });
          cx.shield(true);
          cx.suspend(d.promise, () => { });
        });
      });
      await settle();
      c.batch(() => {
        c.set(w, 9);
        c.dispose(r);
      });
      expect(w.is(Status.Disposed)).toBe(false);
      expect(c.peek(w)).toBe(0);
      d.resolve();
      await settle();
      expect(w.is(Status.Disposed)).toBe(true);
      expect(seen).toEqual(kind === "task" ? ["loading", 0] : [0]);
    });

    test(`a ${kind} written and disposed in one batch takes no write`, async () => {
      let w: any;
      const seen: any[] = [];
      const r = c.root((r) => {
        w = kind === "task" ? r.task(() => Promise.resolve(0)) : r.compute(() => 0);
        r.effect((cx) => { seen.push(cx.loading(w) ? "loading" : cx.get(w)); });
      });
      await settle();
      c.batch(() => {
        c.set(w, 9);
        c.dispose(r);
      });
      await settle();
      expect(w.is(Status.Disposed)).toBe(true);
      expect(seen).toEqual(kind === "task" ? ["loading", 0] : [0]);
    });
  }
});

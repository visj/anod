import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/** Branches only reached by unusual graphs. */

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);
const never = () => new Promise(() => {});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function message(err) {
  const e = err !== null && typeof err === "object" && err.error !== void 0 ? err.error : err;
  return e instanceof Error ? e.message : String(e);
}

describe("a walk that loops around a linked cycle", () => {
  test("a pending-only cycle linked by a task's continuation is reported at the walk's depth check, not descended forever", async () => {
    const s = signal(0);
    /** Recomputes to the same value: what reads it only checks, never re-runs. */
    const k = c.compute((cx) => (cx.get(s), 1));
    let b;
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
    const errors = [];
    const seen = [];
    const r = root((r) => {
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
    const x = signal(1);
    const y = c.compute((cx) => cx.get(x) * 2);
    expect(c.peek(y)).toBe(2);
    c.set(x, 2);
    expect(c.peek(y)).toBe(4);
    c.dispose(r);
  });
});

describe("a write from outside while a step's writes wait to land", () => {
  test("a compute the step already wrote takes the outside write, and both land at once as one change", async () => {
    const src = signal(0);
    const w = c.compute((cx) => cx.get(src));
    const seen = [];
    const log = [];
    const r = root((r) => {
      r.effect((cx) => { seen.push(cx.get(w)); });
      /** The spawn waits on the thenable it returns: a write through its
       *  context from the reaction is a step's, and waits for its tick. */
      r.spawn((cx) => tick().then(() => {
        cx.set(w, 1);
        log.push("step " + c.peek(w));
        /** Runs after the step, before its tick lands the write. */
        queueMicrotask(() => {
          c.set(w, 2);
          log.push("outside " + c.peek(w));
        });
      }));
    });
    await settle();
    await settle();
    expect(log).toEqual(["step 0", "outside 2"]);
    expect(seen).toEqual([0, 2]);
    c.dispose(r);
  });

  test("a compute written from outside lands behind the step's queued signal write, at once", async () => {
    const s = signal(0);
    const src = signal(0);
    const w = c.compute((cx) => cx.get(src));
    const seen = [];
    const log = [];
    const r = root((r) => {
      r.effect((cx) => { seen.push([cx.get(s), cx.get(w)]); });
      r.spawn((cx) => tick().then(() => {
        cx.set(s, 1);
        queueMicrotask(() => {
          c.set(w, 2);
          log.push([c.peek(s), c.peek(w)]);
        });
      }));
    });
    await settle();
    await settle();
    expect(log).toEqual([[1, 2]]);
    expect(seen).toEqual([[0, 0], [1, 2]]);
    c.dispose(r);
  });
});

describe("a queued write to a node that is torn down before it lands", () => {
  for (const kind of ["compute", "task"]) {
    test(`a ${kind} frozen by a disposal that waits for a shield keeps its last value, and drops the write`, async () => {
      const d = deferred();
      let w;
      const seen = [];
      const r = root((r) => {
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
      let w;
      const seen = [];
      const r = root((r) => {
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

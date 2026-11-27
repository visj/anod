import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Branches the suite never reached: a suspend in a sync node, a
 * generator torn down while a step runs, and a wait graph that reaches
 * a task twice.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function msg(err) {
  const e = err && err.error !== void 0 ? err.error : err;
  return e && e.message !== void 0 ? e.message : e;
}

describe("c.suspend() in a sync node", () => {
  test("a compute that suspends fails: only a task and a spawn wait", () => {
    const p = c.compute((cx) => {
      cx.suspend(Promise.resolve(1));
      return 1;
    });
    let seen;
    const r = root((r) => {
      r.effect((cx) => {
        seen = cx.error(p);
      });
    });
    expect(p.is(Status.Error)).toBe(true);
    expect(msg(seen)).toBe("Cannot suspend() in a compute or an effect: use a task or a spawn");
    c.dispose(r);
  });

  test("an effect that suspends fails to its handler", () => {
    const errors = [];
    const r = root((r) => {
      r.recover((err) => {
        errors.push(msg(err));
      });
      r.effect((cx) => {
        cx.suspend(Promise.resolve(1));
      });
    });
    expect(errors).toEqual(["Cannot suspend() in a compute or an effect: use a task or a spawn"]);
    c.dispose(r);
  });
});

describe("a task await after a callback suspend in the same fn", () => {
  test("throws SUSPEND_TWICE, whether the callback's task is loading or settled", () => {
    const d = deferred();
    const errors = [];
    const r = root((r) => {
      const loading = r.task(async (cx) => await cx.suspend(d.promise));
      const ready = r.task(() => 1);
      r.spawn((cx) => {
        cx.suspend(loading, () => {});
        try {
          cx.suspend(ready);
        } catch (err) {
          errors.push(msg(err));
        }
      });
      r.spawn((cx) => {
        cx.suspend(ready, () => {});
        try {
          cx.suspend([ready]);
        } catch (err) {
          errors.push(msg(err));
        }
      });
    });
    expect(errors).toEqual([
      "Cannot call suspend() on a node that is already suspended",
      "Cannot call suspend() on a node that is already suspended"
    ]);
    c.dispose(r);
  });
});

describe("a generator disposed from inside a step", () => {
  /** Every step runs inside a run or a transaction, so the disposal
   *  waits for the step to yield: the generator is then closed. */
  test("a spawn disposed from inside a step is torn down once the step yields: its finally runs, and it takes no further step", async () => {
    const g1 = deferred();
    const g2 = deferred();
    const log = [];
    let sp;
    const r = root((r) => {
      sp = r.spawn(function* (cx) {
        cx.cleanup(() => log.push("clean"));
        try {
          const a = yield g1.promise;
          log.push("step " + a);
          c.dispose(sp);
          log.push("after dispose");
          const b = yield g2.promise;
          log.push("never " + b);
        } finally {
          log.push("finally");
        }
      });
    });
    g1.resolve("a");
    await settle();
    g2.resolve("b");
    await settle();
    expect(log).toEqual(["step a", "after dispose", "clean", "finally"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });
});

describe("a wait graph that reaches a task twice", () => {
  test("a diamond of awaits is no cycle: the waiter gets its value", async () => {
    const gate = deferred();
    const delay = deferred();
    let n;
    const got = [];
    const r = root((r) => {
      const d = r.task(async (cx) => await cx.suspend(gate.promise));
      const b = r.task(async (cx) => (await cx.suspend(d)) + "b");
      const cc = r.task(async (cx) => (await cx.suspend(d)) + "c");
      const a = r.task(async (cx) => (await cx.suspend([b, cc])).join(""));
      n = r.task(async (cx) => {
        await cx.suspend(delay.promise);
        return (await cx.suspend(a)) + "n";
      });
      r.spawn(async (cx) => {
        got.push(await cx.suspend(n));
      });
    });
    await settle();
    delay.resolve();
    await settle();
    gate.resolve("x");
    await settle(30);
    expect(got).toEqual(["xbxcn"]);
    expect(n.is(Status.Error)).toBe(false);
    c.dispose(r);
  });
});

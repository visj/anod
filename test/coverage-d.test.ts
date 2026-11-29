import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";

/**
 * Branches the suite never reached: a suspend in a sync node, a
 * spawn torn down while a step runs, and a wait graph that reaches
 * a task twice.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};

function deferred() {
  let resolve!: (value?: any) => void, reject!: (error?: any) => void;
  const promise = new Promise<any>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function msg(err: any) {
  const e = err && err.error !== void 0 ? err.error : err;
  return e && e.message !== void 0 ? e.message : e;
}

describe("c.suspend() in a sync node", () => {
  test("a compute that suspends fails: only a task and a spawn wait", () => {
    const p = c.compute((cx) => {
      // @ts-expect-error: only a task's context has suspend(); this pins that a compute's throws
      cx.suspend(Promise.resolve(1), () => { });
      return 1;
    });
    let seen;
    const r = c.root((r) => {
      r.effect((cx) => {
        seen = cx.error(p);
      });
    });
    expect(p.is(Status.Error)).toBe(true);
    expect(msg(seen)).toBe("Cannot suspend() in a compute or an effect: use a task or a spawn");
    c.dispose(r);
  });

  test("an effect that suspends fails to its handler", () => {
    const errors: any[] = [];
    const r = c.root((r) => {
      r.recover((err) => {
        errors.push(msg(err));
      });
      r.effect((cx) => {
        // @ts-expect-error: only a spawn's context has suspend(); this pins that an effect's throws
        cx.suspend(Promise.resolve(1), () => { });
      });
    });
    expect(errors).toEqual(["Cannot suspend() in a compute or an effect: use a task or a spawn"]);
    c.dispose(r);
  });
});

describe("a task suspend after a callback suspend in the same fn", () => {
  test("throws SUSPEND_TWICE, whether the callback's task is loading or settled", () => {
    const d = deferred();
    const errors: any[] = [];
    const r = c.root((r) => {
      const loading = r.task((cx) => d.promise);
      const ready = r.task(() => 1);
      r.spawn((cx) => {
        cx.suspend(loading, () => {});
        try {
          cx.suspend(ready, () => {});
        } catch (err) {
          errors.push(msg(err));
        }
      });
      r.spawn((cx) => {
        cx.suspend(ready, () => {});
        try {
          cx.suspend([ready], () => {});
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

describe("a spawn disposed from inside a step", () => {
  /** Every step runs inside a run or a transaction, so the disposal
   *  waits for the step to return. */
  test("a spawn disposed from inside a step is torn down once the step returns, and it takes no further step", async () => {
    const g1 = deferred();
    const g2 = deferred();
    const log: any[] = [];
    let sp: any;
    const r = c.root((r) => {
      sp = r.spawn((cx) => {
        cx.cleanup(() => log.push("clean"));
        cx.suspend(g1.promise, (a) => {
          log.push("step " + a);
          c.dispose(sp);
          log.push("after dispose");
          cx.suspend(g2.promise, (b) => {
            log.push("never " + b);
          });
        });
      });
    });
    g1.resolve("a");
    await settle();
    g2.resolve("b");
    await settle();
    expect(log).toEqual(["step a", "after dispose", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });
});

describe("a wait graph that reaches a task twice", () => {
  test("a diamond of suspends is no cycle: the waiter gets its value", async () => {
    const gate = deferred();
    const delay = deferred();
    let n: any;
    const got: any[] = [];
    const r = c.root((r) => {
      const d = r.task((cx) => { cx.suspend(gate.promise, (v) => v); });
      const b = r.task((cx) => { cx.suspend(d, (v) => v + "b"); });
      const cc = r.task((cx) => { cx.suspend(d, (v) => v + "c"); });
      const a = r.task((cx) => { cx.suspend([b, cc], (v) => v.join("")); });
      n = r.task((cx) => {
        cx.suspend(delay.promise, () => {
          cx.suspend(a, (v) => v + "n");
        });
      });
      r.spawn((cx) => {
        cx.suspend(n, (v) => { got.push(v); });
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

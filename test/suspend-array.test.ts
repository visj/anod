import { describe, test, expect, deferred } from "#test-runner";
import type { Deferred } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Root, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));


describe("suspend([tasks]) consistency", () => {
  test("re-scans when a previously settled task goes back to loading", async () => {
    /**
     * taskA and taskB both depend on `url`. taskA settles quickly,
     * taskB is slower. While waiting for taskB, a trigger causes
     * taskA to re-run (goes back to loading). The suspend should
     * NOT resolve until both are settled again — the snapshot must
     * be consistent.
     */
    const url = c.signal("/api");
    const trigger = c.signal(0);
    let resolveA!: (value: unknown) => void, resolveB!: (value: unknown) => void;

    const taskA = c.task((cx) => {
      let u = cx.get(url);
      let t = cx.get(trigger);
      return cx.suspend(new Promise((r) => { resolveA = r; }), () => {
        return "A:" + u + ":" + t;
      });
    });

    const taskB = c.task((cx) => {
      let u = cx.get(url);
      return cx.suspend(new Promise((r) => { resolveB = r; }), () => {
        return "B:" + u;
      });
    });
    await settle();

    let observed = null;
    c.spawn((cx) => {
      cx.suspend([taskA, taskB], (results) => {
        observed = results;
      });
    });
    await settle();

    /** Settle taskA first. */
    resolveA(void 0);
    await settle();
    /** taskA is settled, taskB is still loading. suspend waits. */
    expect(observed).toBeNull();

    /** Now trigger causes taskA to re-run (goes back to loading). */
    c.set(trigger, 1);
    await settle();
    expect(observed).toBeNull();

    /** Settle taskB. But taskA is loading again! suspend must NOT
     *  resolve yet — it should re-scan and see taskA is loading. */
    resolveB(void 0);
    await settle();
    expect(observed).toBeNull();

    /** Finally settle taskA again. NOW both are settled. */
    resolveA(void 0);
    await settle();
    expect(observed).not.toBeNull();
    expect(observed![0]).toBe("A:/api:1");
    expect(observed![1]).toBe("B:/api");
  });

  test("visited array does not prevent re-checking settled tasks", async () => {
    /**
     * Three tasks. taskA and taskC settle quickly. taskB is slow.
     * While waiting for taskB, taskA goes back to loading.
     * suspend must wait for taskA to settle again.
     */
    let resolveA!: (value: unknown) => void, resolveB!: (value: unknown) => void, resolveC!: (value: unknown) => void;
    const s = c.signal(0);

    const taskA = c.task((cx) => {
      let v = cx.get(s);
      return cx.suspend(new Promise((r) => { resolveA = r; }), () => {
        return "A" + v;
      });
    });
    const taskB = c.task((cx) => {
      return cx.suspend(new Promise((r) => { resolveB = r; }), () => {
        return "B";
      });
    });
    const taskC = c.task((cx) => {
      return cx.suspend(new Promise((r) => { resolveC = r; }), () => {
        return "C";
      });
    });
    await settle();

    let observed = null;
    c.spawn((cx) => {
      cx.suspend([taskA, taskB, taskC], (results) => {
        observed = results;
      });
    });
    await settle();

    /** Settle A and C. B still loading. */
    resolveA(void 0);
    resolveC(void 0);
    await settle();
    expect(observed).toBeNull();

    /** Invalidate taskA — goes back to loading. */
    c.set(s, 1);
    await settle();
    expect(observed).toBeNull();

    /** Settle B. A is still loading! Must not resolve yet. */
    resolveB(void 0);
    await settle();
    expect(observed).toBeNull();

    /** Settle A again. Now all three are settled. */
    resolveA(void 0);
    await settle();
    expect(observed).not.toBeNull();
    expect(observed![0]).toBe("A1");
    expect(observed![1]).toBe("B");
    expect(observed![2]).toBe("C");
  });

  /**
   * dep is a bound task over task, so task's settle marks dep stale and
   * the waiter's re-scan refreshes it: dep's re-run disposes another
   * waiter of task. The waiter on [task, dep] resumes once, with [1, 1],
   * never with dep's old value, and not a second time when dep settles.
   * Any wait on [task, a bound task of task] pins the once.
   */
  test("an array waiter resumes once with a consistent snapshot when a member's update disposes another waiter", async () => {
    const seen: unknown[][] = [];
    let resolveTask!: (value: unknown) => void;
    let other!: Root;
    const r = c.root((r) => {
      const task = r.task((cx) => cx.suspend((resolve) => {
        resolveTask = resolve;
      }));
      const dep = r.task(task, (v, c) => {
        if (v === 1) {
          c.dispose(other);
        }
        return v;
      });
      r.spawn((cx) => {
        cx.suspend([task, dep], (values) => {
          seen.push(["w1", values]);
        });
      });
      other = r.root((r2) => {
        r2.spawn((cx) => {
          cx.suspend(task, () => { });
        });
      });
      r.spawn((cx) => {
        cx.suspend(task, () => {
          seen.push(["w3"]);
        });
      });
    });
    resolveTask(1);
    await settle(20);
    expect(seen.filter((s) => s[0] === "w1")).toEqual([["w1", [1, 1]]]);
    expect(seen.filter((s) => s[0] === "w3").length).toBe(1);
    c.dispose(r);
  });
});

describe("suspend([tasks]) keeps its own copy of the array", () => {
  function deferred() {
    let resolve!: (value?: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  test("changing the array after a callback suspend started does not change what it waits on", async () => {
    const da = deferred();
    const db = deferred();
    let got;
    const a = c.task((cx) => cx.suspend(da.promise, (v) => v));
    const b = c.task((cx) => cx.suspend(db.promise, (v) => v));
    c.spawn((cx) => {
      const arr = [a, b];
      cx.suspend(arr, (values) => {
        got = values;
      });
      arr.length = 0;
    });
    da.resolve(1);
    db.resolve(2);
    await settle();
    expect(got).toEqual([1, 2]);
  });

  test("a member whose re-run changes the array while the wait reads it does not change the wait", async () => {
    const s = c.signal(1);
    const arr: (Compute<number> | Task<number, undefined>)[] = [];
    const a = c.compute((cx) => {
      const v = cx.get(s);
      if (v === 2) {
        arr.pop();
      }
      return v;
    });
    const b = c.task((cx) => {
      return cx.suspend(tick(), () => 3);
    });
    arr.push(a, b);
    c.peek(a);
    c.set(s, 2);
    let got;
    c.spawn((cx) => {
      cx.suspend(arr, (v) => {
        got = v;
      });
    });
    await settle();
    expect(arr).toEqual([a]);
    expect(got).toEqual([2, 3]);
  });

  test("an array of plain values resolves to a new array, not the one given", async () => {
    const input = [1, "a", null];
    let got = null as (string | number | null)[] | null;
    const r = c.root((r) => {
      r.spawn((c) => {
        c.suspend(input, (v) => {
          got = v;
        });
      });
    });
    await settle();
    expect(got).toEqual([1, "a", null]);
    expect(got).not.toBe(input);
    c.dispose(r);
  });
});

describe("suspend([tasks]) cycles", () => {
  function later() {
    let resolve!: (value?: unknown) => void;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  }

  test("an array wait that closes a cycle fails with a cycle error", async () => {
    const gate = later();
    const ready = c.signal(1);
    let t2: unknown;
    const t1 = c.task((c) => {
      return c.suspend(gate.promise, () => c.suspend([ready, t2], (v) => v));
    }, 0);
    t2 = c.task((c) => c.suspend(t1, (v) => v), 0);
    gate.resolve();
    await settle();
    expect(t1.is(Status.Error)).toBe(true);
    expect(String((c.peek(t1) as Defect<Error>).error.message)).toBe("Cycle detected");
  });

  test("with callbacks, onReject receives the cycle error", async () => {
    const gate = later();
    const phase = c.signal(0);
    const ready = c.signal(1);
    let t2!: Task<unknown>;
    let rejected = null;
    const t1 = c.task((c) => {
      if (c.get(phase) === 0) {
        return c.suspend(gate.promise, (v) => v);
      }
      return c.suspend([ready, t2], () => "resolved", (err) => {
        rejected = err;
        return "recovered";
      });
    }, 0);
    t2 = c.task((c) => c.suspend(t1, (v) => v), 0);
    c.set(phase, 1);
    c.peek(t1);
    await settle();
    expect(rejected).not.toBe(null);
    expect(String(rejected!.error.message)).toBe("Cycle detected");
    expect(c.peek(t1)).toBe("recovered");
  });
  test("an array wait that closes a cycle fails each task once, as the single-task form does", async () => {
    for (const array of [false, true]) {
      const go = c.signal(false);
      let b!: Task<number>;
      let ra = 0;
      let rb = 0;
      const a = c.task((c) => {
        ra++;
        if (c.get(go)) {
          return array ? c.suspend([b], (v) => v[0]) : c.suspend(b, (v) => v);
        }
        return c.suspend(tick(), () => 1);
      }, 0);
      b = c.task((c) => {
        rb++;
        return c.suspend(tick(), () => {
          return array ? c.suspend([a], (v) => v[0]) : c.suspend(a, (v) => v);
        });
      }, 0);
      const e = c.effect((c) => {
        c.loading([a, b]);
      });
      await settle(10);
      c.set(go, true);
      await settle(200);
      const loading = a.is(Status.Loading) || b.is(Status.Loading);
      c.dispose(e);
      c.dispose(a);
      c.dispose(b);
      expect(loading).toBe(false);
      expect([ra, rb]).toEqual([2, 2]);
    }
  });
});

describe("suspend([tasks]) members", () => {
  test("a loading task listed twice calls the step once, with its value twice", async () => {
    const d = deferred();
    const t = c.task((c) => c.suspend(d.promise, (v) => v));
    const got: ([unknown, unknown] | string)[] = [];
    c.spawn((c) => {
      c.suspend([t, t], (v) => {
        got.push(v);
        c.suspend(Promise.resolve("next"), (n) => {
          got.push(n);
        });
      });
    });
    d.resolve(7);
    await settle(10);
    expect(got).toEqual([[7, 7], "next"]);
  });

  test("an empty array calls back with [] once the fn returns", async () => {
    const order: ((string | [])[] | string)[] = [];
    c.spawn((c) => {
      c.suspend([], (v) => {
        order.push(["cb", v]);
      });
      order.push("after");
    });
    expect(order).toEqual(["after", ["cb", []]]);
  });

  test("a signal member is read when the last member settles, and a write to it re-runs the waiter", async () => {
    const s = c.signal(1);
    const d = deferred();
    const log: unknown[][] = [];
    c.spawn((c) => {
      c.suspend([s, c.task((c) => c.suspend(d.promise, (v) => v))], ([a, b]) => {
        log.push([a, b]);
      });
    });
    const t = c.task((c) => c.suspend(Promise.resolve(10), (v) => v));
    const sums: number[] = [];
    c.spawn((c) => {
      c.suspend([t, s], ([a, b]) => {
        sums.push(a + b);
      });
    });
    c.set(s, 2);
    d.resolve("t");
    await settle(10);
    expect(log[log.length - 1]).toEqual([2, "t"]);
    expect(sums).toEqual([12]);
    c.set(s, 3);
    await settle(10);
    expect(sums).toEqual([12, 13]);
  });

  test("a stale lazy member after the one the wait is blocked on is pulled, so the snapshot is fresh", async () => {
    const id = c.signal(1);
    const lazy = c.task((c) => "L" + c.get(id));
    c.peek(lazy);
    const d = deferred();
    const blocker = c.task((c) => c.suspend(d.promise, (v) => v));
    const got: [unknown, string][] = [];
    c.spawn((c) => {
      c.suspend([blocker, lazy], (v) => {
        got.push(v);
      });
    });
    c.set(id, 2);
    d.resolve("B");
    await settle(10);
    expect(got).toEqual([["B", "L2"]]);
  });

  test("a failed array wait depends on the members up to the failing one, not the ones after", async () => {
    const a = c.signal(0);
    const b = c.signal(0);
    const c3 = c.signal(0);
    const c4 = c.signal(0);
    let d1!: Deferred<unknown>, d2!: Deferred<unknown>;
    const log: string[] = [];
    c.root((r) => {
      const t1 = r.task((cx) => {
        cx.get(a);
        d1 = deferred();
        return cx.suspend(d1.promise, (v) => v);
      });
      const t2 = r.task((cx) => {
        cx.get(b);
        d2 = deferred();
        return cx.suspend(d2.promise, (v) => v);
      });
      const t3 = r.task((cx) => cx.get(c3));
      const t4 = r.task((cx) => cx.get(c4));
      r.spawn((cx) => {
        log.push("run");
        cx.recover((e) => {
          log.push("rec:" + e.error);
        });
        cx.suspend([t1, t2, t3, t4], () => {
          log.push("resumed");
        });
      });
    });
    d1.resolve(1);
    await settle(10);
    d2.reject("t2 failed");
    await settle(10);
    expect(log).toEqual(["run", "rec:t2 failed"]);
    /** t3 and t4 were never read. */
    c.set(c3, 1);
    c.set(c4, 1);
    await settle(10);
    expect(log).toEqual(["run", "rec:t2 failed"]);
    /** t1 was read: it reloads, and the spawn runs again. */
    c.set(a, 1);
    await settle(10);
    expect(log).toEqual(["run", "rec:t2 failed", "run"]);
  });

  test("a wait on a failed task and a promise fails once, and the promise settling does not re-run it", async () => {
    for (const failedFirst of [true, false]) {
      let runs = 0;
      let errs = 0;
      const r = c.root((r) => {
        const bad = r.task(() => {
          throw new Error("bad");
        });
        r.spawn((cx) => {
          runs++;
          cx.recover(() => {
            errs++;
          });
          cx.suspend(failedFirst ? [bad, Promise.resolve(1)] : [Promise.resolve(1), bad], () => { });
        });
      });
      await settle(20);
      c.dispose(r);
      expect(runs).toBe(1);
      expect(errs).toBe(1);
    }
  });

  /** As with a single task, which subscribes before it fails the wait. */
  test("catching an already-failed member keeps the spawn subscribed, so it re-runs when the member recovers", async () => {
    const ok = c.signal(false);
    const log: string[] = [];
    const r = c.root((r) => {
      const a = r.task((c) => c.suspend(tick(), () => "A"));
      const b = r.task((c) => {
        const v = c.get(ok);
        return c.suspend(tick(), () => {
          if (!v) {
            throw new Error("nope");
          }
          return "B";
        });
      });
      r.spawn((c) => {
        c.suspend(delay(5), () => {
          c.suspend(
            [a, b],
            ([x, y]) => {
              log.push(x + y);
            },
            () => {
              log.push("err");
            }
          );
        });
      });
    });
    await delay(20);
    expect(log).toEqual(["err"]);
    c.set(ok, true);
    await delay(20);
    expect(log).toEqual(["err", "AB"]);
    c.dispose(r);
  });
});

describe("suspend([tasks]) disposed members", () => {
  test("disposing any loading member rejects the wait with the disposal's PANIC, through recover and onReject alike", async () => {
    for (const blocked of [0, 1]) {
      let inner;
      const holder = c.root((r) => {
        inner = r.task((c) => c.suspend(new Promise(() => {}), (v) => v), 0);
      });
      const other = c.task((c) => c.suspend(new Promise(() => {}), (v) => v), 0);
      const members = blocked === 0 ? [inner, other] : [other, inner];
      let caught = null as Defect<unknown> | null;
      let cb = null as Defect<unknown> | null;
      const r = c.root((r) => {
        r.spawn((c) => {
          c.recover((e) => {
            caught = e;
            return true;
          });
          c.suspend(members, () => {});
        });
        r.spawn((c) => {
          c.suspend(members, () => {}, (e) => {
            cb = e;
          });
        });
      });
      c.dispose(holder);
      await settle(10);
      expect(caught !== null && caught.type).toBe(Defect.Panic);
      expect((caught!.error as Error).message).toBe("Awaited task was disposed");
      expect(cb !== null && cb.type).toBe(Defect.Panic);
      c.dispose(r);
      c.dispose(other);
    }
  });

  test("two members disposed together, or one task listed twice, reject the wait once", async () => {
    let a!: Task<unknown>, b!: Task<unknown>;
    const owner = c.root((c) => {
      a = c.task((c) => c.suspend(new Promise(() => {}), (v) => v), 0);
      b = c.task((c) => c.suspend(new Promise(() => {}), (v) => v), 0);
    });
    const calls: (string | number)[] = [];
    c.spawn((c) => {
      c.suspend([a, b], () => calls.push("ok"), (e) => {
        calls.push(e.type);
      });
    });
    c.spawn((c) => {
      c.recover((e) => {
        calls.push("twice " + (e.error as Error).message);
        return true;
      });
      c.suspend([a, 1, a], () => { });
    });
    c.dispose(owner);
    await settle(10);
    expect(calls).toEqual([Defect.Panic, "twice Awaited task was disposed"]);
  });

  test("a settled member disposed while the wait blocks on another rejects the wait instead of resolving with null", async () => {
    const da = deferred();
    let out: unknown = "none";
    const errors: Defect<unknown>[] = [];
    let b!: Task<string>;
    const r = c.root((r) => {
      const a = r.task((c) => c.suspend(da.promise, (v) => v));
      b = r.task((c) => c.suspend(tick(), () => "B"));
      r.spawn((c) => {
        c.recover((e) => {
          errors.push(e);
          return true;
        });
        c.suspend([a, b], (v) => {
          out = v;
        });
      });
    });
    await settle(10);
    c.dispose(b);
    da.resolve("A");
    await settle(10);
    expect(out).toBe("none");
    expect(errors.length).toBe(1);
    expect(errors[0].type).toBe(Defect.Panic);
    c.dispose(r);
  });
});

describe("suspend([tasks]) waits left behind once it resolves", () => {
  test("an array that ends inside the settle of a member it also waits on settles with its next step", async () => {
    const d = deferred<number>();
    const t0 = c.task((c) => c.suspend(d.promise, (v) => v));
    const t2 =c.task((c) => c.suspend(t0, (v) => v + 1));
    const t4 = c.task((c) => c.suspend([t2, t0], ([a, b]) => c.suspend(Promise.resolve(0), () => a + b)));
    const t1 = c.task((c) => c.suspend([t0, t0], (vals) => c.suspend(Promise.resolve(0), () => "v" + vals.join())));
    d.resolve(10);
    await settle(10);
    expect(c.peek(t4)).toBe(21);
    expect(c.peek(t1)).toBe("v10,10");
  });

  test("a spawn whose array lists a loading task twice runs its deferred fn after its last step", async () => {
    const d = deferred();
    const d2 = deferred();
    const t0 = c.task((c) => c.suspend(d.promise, (v) => v));
    const log: string[] = [];
    c.spawn((c) => {
      c.defer(() => log.push("fin"));
      c.suspend([t0, t0], () => c.suspend(d2.promise, (x) => {
        log.push("step " + x);
      }));
    });
    d.resolve(1);
    await settle(10);
    d2.resolve("x");
    await settle(10);
    expect(log).toEqual(["step x", "fin"]);
  });
});

describe("suspend([tasks]) reloads side by side", () => {
  /** B3 of break-it round 9: a member that settled stayed lazy while the await waited on another, so a change reloaded the two one after the other. The awaiter now stays a waiter of every task while the await is live. */
  for (const order of ["settled first", "settled last"]) {
    test(`a member that settled reloads at once when its dep changes, ${order} in the array`, async () => {
      const sent: string[] = [];
      const open: Record<string, (value: string) => void> = {};
      const call = (key: string) => new Promise<string>((resolve) => { sent.push(key); open[key] = resolve; });
      const id = c.signal(1);
      const shown: string[] = [];
      const app = c.root((c) => {
        const slow = c.task(id, (i, c) => c.suspend(call("slow" + i), (v) => v));
        const fast = c.task(id, (i, c) => c.suspend(call("fast" + i), (v) => v));
        const pair = order === "settled first" ? [fast, slow] : [slow, fast];
        c.spawn((c) => {
          c.suspend(pair, (values) => {
            shown.push(values.join("|"));
          });
        });
      });
      open.fast1("F1");
      await settle();
      c.set(id, 2);
      await settle();
      expect(sent.sort()).toEqual(["fast1", "fast2", "slow1", "slow2"]);
      open.slow2("S2");
      open.fast2("F2");
      await settle(10);
      expect(shown).toEqual([order === "settled first" ? "F2|S2" : "S2|F2"]);
      c.dispose(app);
    });
  }
});

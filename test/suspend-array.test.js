import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";
import { Defect } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = async (n = 5) => {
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

describe("suspend([tasks]) consistency", () => {
  test("re-scans when a previously settled task goes back to loading", async () => {
    /**
     * taskA and taskB both depend on `url`. taskA settles quickly,
     * taskB is slower. While waiting for taskB, a trigger causes
     * taskA to re-run (goes back to loading). The suspend should
     * NOT resolve until both are settled again — the snapshot must
     * be consistent.
     */
    const url = signal("/api");
    const trigger = signal(0);
    let resolveA, resolveB;

    const taskA = c.task(async (cx) => {
      let u = cx.get(url);
      let t = cx.get(trigger);
      await cx.suspend(new Promise((r) => { resolveA = r; }));
      return "A:" + u + ":" + t;
    });

    const taskB = c.task(async (cx) => {
      let u = cx.get(url);
      await cx.suspend(new Promise((r) => { resolveB = r; }));
      return "B:" + u;
    });
    await settle();

    let observed = null;
    c.spawn(async (cx) => {
      let results = await cx.suspend([taskA, taskB]);
      observed = results;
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
    expect(observed[0]).toBe("A:/api:1");
    expect(observed[1]).toBe("B:/api");
  });

  test("visited array does not prevent re-checking settled tasks", async () => {
    /**
     * Three tasks. taskA and taskC settle quickly. taskB is slow.
     * While waiting for taskB, taskA goes back to loading.
     * suspend must wait for taskA to settle again.
     */
    let resolveA, resolveB, resolveC;
    const s = signal(0);

    const taskA = c.task(async (cx) => {
      let v = cx.get(s);
      await cx.suspend(new Promise((r) => { resolveA = r; }));
      return "A" + v;
    });
    const taskB = c.task(async (cx) => {
      await cx.suspend(new Promise((r) => { resolveB = r; }));
      return "B";
    });
    const taskC = c.task(async (cx) => {
      await cx.suspend(new Promise((r) => { resolveC = r; }));
      return "C";
    });
    await settle();

    let observed = null;
    c.spawn(async (cx) => {
      let results = await cx.suspend([taskA, taskB, taskC]);
      observed = results;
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
    expect(observed[0]).toBe("A1");
    expect(observed[1]).toBe("B");
    expect(observed[2]).toBe("C");
  });
});

describe("suspend([tasks]) keeps its own copy of the array", () => {
  function deferred() {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  test("changing the array after an await started does not change what it waits on", async () => {
    const da = deferred();
    const db = deferred();
    let got;
    const a = c.task(async (cx) => await cx.suspend(da.promise));
    const b = c.task(async (cx) => await cx.suspend(db.promise));
    c.spawn(async (cx) => {
      const arr = [a, b];
      const p = cx.suspend(arr);
      arr.pop();
      arr.push("x");
      got = await p;
    });
    da.resolve(1);
    db.resolve(2);
    await settle();
    expect(got).toEqual([1, 2]);
  });

  test("changing the array after a callback suspend started does not change what it waits on", async () => {
    const da = deferred();
    const db = deferred();
    let got;
    const a = c.task(async (cx) => await cx.suspend(da.promise));
    const b = c.task(async (cx) => await cx.suspend(db.promise));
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

  test("a member whose re-run changes the array while the await reads it does not change the await", async () => {
    const s = signal(1);
    const arr = [];
    const a = c.compute((cx) => {
      const v = cx.get(s);
      if (v === 2) {
        arr.pop();
      }
      return v;
    });
    const b = c.task(async (cx) => {
      await cx.suspend(tick());
      return 3;
    });
    arr.push(a, b);
    c.peek(a);
    c.set(s, 2);
    let got;
    c.spawn(async (cx) => {
      got = await cx.suspend(arr);
    });
    await settle();
    expect(arr).toEqual([a]);
    expect(got).toEqual([2, 3]);
  });
});

describe("suspend([tasks]) cycles", () => {
  function later() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  }

  test("an array await that closes a cycle fails with a cycle error", async () => {
    const gate = later();
    const ready = signal(1);
    let t2;
    const t1 = c.task(async (c) => {
      await c.suspend(gate.promise);
      return c.suspend([ready, t2]);
    }, 0);
    t2 = c.task(async (c) => c.suspend(t1), 0);
    gate.resolve();
    await settle();
    expect(t1.is(Status.Error)).toBe(true);
    expect(String(c.peek(t1).error.message)).toBe("Cycle detected");
  });

  test("with callbacks, onReject receives the cycle error", async () => {
    const gate = later();
    const phase = signal(0);
    const ready = signal(1);
    let t2;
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
    t2 = c.task(async (c) => c.suspend(t1), 0);
    c.set(phase, 1);
    c.peek(t1);
    await settle();
    expect(rejected).not.toBe(null);
    expect(String(rejected.error.message)).toBe("Cycle detected");
    expect(c.peek(t1)).toBe("recovered");
  });
  test("an array await that closes a cycle fails each task once, as the single-task form does", async () => {
    for (const array of [false, true]) {
      const go = signal(false);
      let b;
      let ra = 0;
      let rb = 0;
      const a = c.task(async (c) => {
        ra++;
        if (c.get(go)) {
          return array ? (await c.suspend([b]))[0] : await c.suspend(b);
        }
        await c.suspend(tick());
        return 1;
      }, 0);
      b = c.task(async (c) => {
        rb++;
        await c.suspend(tick());
        return array ? (await c.suspend([a]))[0] : await c.suspend(a);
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
  test("a loading task listed twice resumes the await once, with its value twice", async () => {
    const d = deferred();
    const t = c.task((c) => c.suspend(d.promise));
    const got = [];
    c.spawn(async (c) => {
      got.push(await c.suspend([t, t]));
      got.push(await c.suspend(Promise.resolve("next")));
    });
    d.resolve(7);
    await settle(10);
    expect(got).toEqual([[7, 7], "next"]);
  });

  test("an empty array gives [] a microtask later, and with callbacks calls back once the fn returns", async () => {
    const order = [];
    let p;
    c.spawn((c) => {
      p = c.suspend([]);
    });
    c.spawn((c) => {
      c.suspend([], (v) => {
        order.push(["cb", v]);
      });
      order.push("after");
    });
    expect(order).toEqual(["after", ["cb", []]]);
    expect(await p).toEqual([]);
  });

  test("a signal member is read when the last member settles, and a write to it re-runs the awaiter", async () => {
    const s = signal(1);
    const d = deferred();
    const log = [];
    c.spawn(async (c) => {
      const [a, b] = await c.suspend([s, c.task((c) => c.suspend(d.promise))]);
      log.push([a, b]);
    });
    const t = c.task((c) => c.suspend(Promise.resolve(10)));
    const sums = [];
    c.spawn(async (c) => {
      const [a, b] = await c.suspend([t, s]);
      sums.push(a + b);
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

  test("a stale lazy member after the one the await is blocked on is pulled, so the snapshot is fresh", async () => {
    const id = signal(1);
    const lazy = c.task((c) => "L" + c.get(id));
    c.peek(lazy);
    const d = deferred();
    const blocker = c.task((c) => c.suspend(d.promise));
    const got = [];
    c.spawn(async (c) => {
      got.push(await c.suspend([blocker, lazy]));
    });
    c.set(id, 2);
    d.resolve("B");
    await settle(10);
    expect(got).toEqual([["B", "L2"]]);
  });

  test("a failed array await depends on the members up to the failing one, not the ones after", async () => {
    const a = signal(0);
    const b = signal(0);
    const c3 = signal(0);
    const c4 = signal(0);
    let d1, d2;
    const log = [];
    root((r) => {
      const t1 = r.task(async (cx) => {
        cx.get(a);
        d1 = deferred();
        return cx.suspend(d1.promise);
      });
      const t2 = r.task(async (cx) => {
        cx.get(b);
        d2 = deferred();
        return cx.suspend(d2.promise);
      });
      const t3 = r.task((cx) => cx.get(c3));
      const t4 = r.task((cx) => cx.get(c4));
      r.spawn(async (cx) => {
        log.push("run");
        cx.recover((e) => {
          log.push("rec:" + e.error);
        });
        await cx.suspend([t1, t2, t3, t4]);
        log.push("resumed");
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

  test("an await of a failed task and a promise fails once, and the promise settling does not re-run it", async () => {
    for (const failedFirst of [true, false]) {
      let runs = 0;
      let errs = 0;
      const r = root((r) => {
        const bad = r.task(() => {
          throw new Error("bad");
        });
        r.spawn(async (cx) => {
          runs++;
          cx.recover(() => {
            errs++;
          });
          await cx.suspend(failedFirst ? [bad, Promise.resolve(1)] : [Promise.resolve(1), bad]);
        });
      });
      await settle(20);
      c.dispose(r);
      expect(runs).toBe(1);
      expect(errs).toBe(1);
    }
  });
});

describe("suspend([tasks]) disposed members", () => {
  test("disposing any loading member rejects the await with the disposal's PANIC, through await and callbacks alike", async () => {
    for (const blocked of [0, 1]) {
      let inner;
      const holder = root((r) => {
        inner = r.task((c) => c.suspend(new Promise(() => {})), 0);
      });
      const other = c.task((c) => c.suspend(new Promise(() => {})), 0);
      const members = blocked === 0 ? [inner, other] : [other, inner];
      let caught = null;
      let cb = null;
      const r = root((r) => {
        r.spawn(async (c) => {
          try {
            await c.suspend(members);
          } catch (e) {
            caught = e;
          }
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
      expect(caught.error.message).toBe("Awaited task was disposed");
      expect(cb !== null && cb.type).toBe(Defect.Panic);
      c.dispose(r);
      c.dispose(other);
    }
  });

  test("two members disposed together, or one task listed twice, reject the await once", async () => {
    let a, b;
    const owner = root((c) => {
      a = c.task((c) => c.suspend(new Promise(() => {})), 0);
      b = c.task((c) => c.suspend(new Promise(() => {})), 0);
    });
    const calls = [];
    c.spawn((c) => {
      c.suspend([a, b], () => calls.push("ok"), (e) => {
        calls.push(e.type);
      });
    });
    c.spawn(async (c) => {
      c.recover((e) => {
        calls.push("twice " + e.error.message);
        return true;
      });
      await c.suspend([a, 1, a]);
    });
    c.dispose(owner);
    await settle(10);
    expect(calls).toEqual([Defect.Panic, "twice Awaited task was disposed"]);
  });
});

describe("suspend([tasks]) waits left behind once it resolves", () => {
  test("an array that ends inside the settle of a member it also waits on settles with its next step", async () => {
    const d = deferred();
    const t0 = c.task((c) => c.suspend(d.promise));
    const t2 = c.task((c) => c.suspend(t0, (v) => v + 1));
    const t4 = c.task((c) => c.suspend([t2, t0], ([a, b]) => c.suspend(Promise.resolve(0), () => a + b)));
    const t1 = c.task((c) => c.suspend([t0, t0], (vals) => c.suspend(Promise.resolve(0), () => "v" + vals.join())));
    d.resolve(10);
    await settle(10);
    expect(c.peek(t4)).toBe(21);
    expect(c.peek(t1)).toBe("v10,10");
  });

  test("a spawn whose array lists a loading task twice runs its finalizer after its last step", async () => {
    const d = deferred();
    const d2 = deferred();
    const t0 = c.task((c) => c.suspend(d.promise));
    const log = [];
    c.spawn((c) => {
      c.finalize(() => log.push("fin"));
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
      const sent = [];
      const open = {};
      const call = (key) => new Promise((resolve) => { sent.push(key); open[key] = resolve; });
      const id = signal(1);
      const shown = [];
      const app = root((c) => {
        const slow = c.task(id, async (i, c) => await c.suspend(call("slow" + i)));
        const fast = c.task(id, async (i, c) => await c.suspend(call("fast" + i)));
        const pair = order === "settled first" ? [fast, slow] : [slow, fast];
        c.spawn(async (c) => {
          const values = await c.suspend(pair);
          shown.push(values.join("|"));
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

import { describe, test, expect, errorsOf, thrown, deferred } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { Effect, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


const never = () => new Promise(() => {});


/** A root with a shielded spawn that never ends on its own. */
function shieldedRoot(onCleanup: () => void) {
  return c.root((r) => {
    r.cleanup(onCleanup);
    r.spawn((cx) => {
      cx.shield();
      cx.suspend(never(), () => {});
    });
  });
}

/** A write no earlier error could belong to: returns what it threw, or null. */
function unrelatedWrite(): unknown {
  const x = c.signal(0);
  const e = c.effect((cx) => {
    cx.get(x);
  });
  let err: unknown = null;
  try {
    c.set(x, 1);
  } catch (caught) {
    err = caught;
  }
  c.dispose(e);
  return err;
}

/**
 * c.shield(): while the activation loads, its own re-run waits, and
 * follows once it settles or fails. Its disposal does not wait, nor
 * does an owner's re-run.
 */
describe("shield", () => {
  describe("spawn", () => {
    test("shielded spawn completes body before re-running", async () => {
      const s1 = c.signal([1, 2, 3]);
      let saved: number[] = [];
      let runs = 0;

      c.spawn((c) => {
        runs++;
        let arr = c.get(s1);
        c.shield();
        function save(i: number): void {
          if (i < arr.length) {
            c.suspend(tick(), () => {
              saved.push(arr[i]);
              save(i + 1);
            });
          }
        }
        save(0);
      });
      await settle();
      expect(runs).toBe(1);
      expect(saved).toEqual([1, 2, 3]);

      saved = [];
      c.set(s1, [4, 5]);
      await settle();
      expect(runs).toBe(2);
      expect(saved).toEqual([4, 5]);
    });

    test("shielded spawn ignores mid-flight dep changes", async () => {
      const s1 = c.signal(1);
      let steps: string[] = [];
      let resolve!: (value?: unknown) => void;

      c.spawn((c) => {
        let val = c.get(s1);
        c.shield();
        steps.push("start:" + val);
        c.suspend(new Promise((r) => { resolve = r; }), () => {
          steps.push("end:" + val);
        });
      });
      await settle();
      expect(steps).toEqual(["start:1"]);

      c.set(s1, 2);
      await settle();
      expect(steps).toEqual(["start:1"]);

      resolve(void 0);
      await settle();
      expect(steps).toEqual(["start:1", "end:1", "start:2"]);

      resolve(void 0);
      await settle();
      expect(steps).toEqual(["start:1", "end:1", "start:2", "end:2"]);
    });

    test("shielded spawn re-runs when dep changed during the shield", async () => {
      const s1 = c.signal(1);
      let runs = 0;
      let resolve!: (value?: unknown) => void;
      let values: number[] = [];

      c.spawn((cx) => {
        runs++;
        let val = cx.get(s1);
        cx.shield();
        cx.suspend(new Promise((r) => { resolve = r; }), () => {
          values.push(val);
        });
      });
      await settle();
      expect(runs).toBe(1);

      c.set(s1, 2);
      await settle();
      expect(runs).toBe(1);

      resolve(void 0);
      await settle();
      expect(values).toEqual([1]);
      expect(runs).toBe(2);

      resolve(void 0);
      await settle();
      expect(values).toEqual([1, 2]);
    });

    /** The step's write is not a change of the spawn's deps: the re-run
     *  the shield held back still follows. */
    test("a shielded step that writes another signal keeps the re-run the shield held back", async () => {
      const list = c.signal("a");
      const status = c.signal("idle");
      const runs: string[] = [];
      const ds: Deferred<unknown>[] = [];
      const r = c.root((r) => {
        r.spawn((cx) => {
          const v = cx.get(list);
          runs.push(v);
          cx.shield();
          const d = deferred();
          ds.push(d);
          cx.suspend(d.promise, () => {
            cx.set(status, "saved:" + v);
          });
        });
      });
      c.set(list, "b");
      ds[0].resolve();
      await settle();
      expect(c.peek(status)).toBe("saved:a");
      expect(runs).toEqual(["a", "b"]);
      c.dispose(r);
    });

    test("a spawn that shields and returns without suspending re-runs on the next change", async () => {
      const s = c.signal(0);
      let runs = 0;
      c.spawn((cx) => {
        cx.get(s);
        cx.shield();
        runs++;
      });
      c.set(s, 1);
      await settle();
      expect(runs).toBe(2);
    });

    test("shielded spawn re-runs when a transitive dep changed (FLAG_PENDING)", async () => {
      const s1 = c.signal(1);
      const c1 = c.compute(s1, (val) => val * 2);
      let resolve!: (value?: unknown) => void;
      let values: number[] = [];

      c.spawn((cx) => {
        let val = cx.get(c1);
        cx.shield();
        cx.suspend(new Promise((r) => { resolve = r; }), () => {
          values.push(val);
        });
      });
      await settle();

      c.set(s1, 2);
      await settle();
      resolve(void 0);
      await settle();
      expect(values).toEqual([2]);

      resolve(void 0);
      await settle();
      expect(values).toEqual([2, 4]);
    });

    test("shielding twice in one activation holds once", async () => {
      const s = c.signal(0);
      let runs = 0;
      const d = deferred();
      c.spawn((cx) => {
        runs++;
        cx.get(s);
        cx.shield();
        cx.shield();
        if (runs === 1) {
          cx.suspend(d.promise, () => {});
        }
      });
      c.set(s, 1);
      d.resolve();
      await settle();
      expect(runs).toBe(2);
      c.set(s, 2);
      await settle();
      expect(runs).toBe(3);
    });

    test("a task's shield: its owner's disposal does not wait", async () => {
      const d = deferred();
      let t!: Task<unknown>;
      const r = c.root((r) => {
        t = r.task((cx) => {
          cx.shield();
          return cx.suspend(d.promise, (v) => v);
        });
        r.effect((cx) => { cx.get(t); });
      });
      c.dispose(r);
      expect(t.is(Status.Disposed)).toBe(true);
      d.resolve(1);
      await settle();
      expect(t.is(Status.Disposed)).toBe(true);
    });
  });

  describe("spawn with a callback", () => {
    test("a callback suspend holds the shield until it delivers", async () => {
      const s = c.signal(0);
      let runs = 0;
      let done!: (value?: unknown) => void;
      c.spawn((cx) => {
        runs++;
        cx.get(s);
        cx.shield();
        cx.suspend((resolve) => { done = resolve; });
      });
      c.set(s, 1);
      expect(runs).toBe(1);
      done();
      await settle();
      expect(runs).toBe(2);
    });
  });

  describe("sync effect", () => {
    test("the shield ends when the fn returns", () => {
      const s = c.signal(0);
      let runs = 0;
      c.effect((cx) => {
        cx.get(s);
        // @ts-expect-error: a sync effect has no run in flight to shield
        cx.shield();
        runs++;
      });
      c.set(s, 1);
      expect(runs).toBe(2);
    });

    test("a sync effect that shields is disposed with its owner: its cleanup runs", () => {
      let cleaned = 0;
      const r = c.root((r) => {
        r.effect((cx) => {
          // @ts-expect-error: a sync effect has no run in flight to shield
          cx.shield();
          cx.cleanup(() => {
            cleaned++;
          });
        });
      });
      c.dispose(r);
      expect(cleaned).toBe(1);
    });
  });

  describe("owners", () => {

    test("siblings keep updating while a shield is active", async () => {
      const s = c.signal(0);
      const seen: number[] = [];
      const d = deferred();
      c.root((r) => {
        r.spawn((sc) => {
          sc.shield();
          sc.suspend(d.promise, () => {});
        });
        r.effect((cx) => {
          seen.push(cx.get(s));
        });
      });
      c.set(s, 1);
      c.set(s, 2);
      expect(seen).toEqual([0, 1, 2]);
      d.resolve();
      await settle();
    });

  });

  describe("dispose while shielded", () => {

    test("an effect that shields and throws on a re-run is still disposed", () => {
      const s = c.signal(0);
      let cleaned = 0;
      c.root((r) => {
        r.recover(() => true);
        r.effect((cx) => {
          cx.cleanup(() => cleaned++);
          if (cx.get(s) > 0) {
            // @ts-expect-error: a sync effect has no run in flight to shield
            cx.shield();
            throw new Error("boom");
          }
        });
      });
      c.set(s, 1);
      /** One for the re-run's teardown of run 1, one for the disposal. */
      expect(cleaned).toBe(2);
    });

    test("a sync effect that shields and throws is still disposed", () => {
      let cleaned = 0;
      c.root((r) => {
        r.recover(() => true);
        r.effect((cx) => {
          cx.cleanup(() => cleaned++);
          // @ts-expect-error: a sync effect has no run in flight to shield
          cx.shield();
          throw new Error("boom");
        });
      });
      expect(cleaned).toBe(1);
    });
  });

  describe("dispose of a shielded tree", () => {
    test("does not wait for the shield: revokes, cleans up, drops the continuation", async () => {
      const d = deferred();
      let revoked = false;
      let cleaned = false;
      let resumed = false;
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.cleanup(() => { cleaned = true; });
          sc.shield();
          sc.revoke(() => { revoked = true; });
          sc.suspend(d.promise, () => {
            resumed = true;
          });
        });
      });
      c.dispose(r1);
      expect(revoked).toBe(true);
      expect(cleaned).toBe(true);
      expect(r1.is(Status.Disposed)).toBe(true);
      d.resolve();
      await settle();
      expect(resumed).toBe(false);
    });

    test("leaves unrelated reactive work running", async () => {
      const s = c.signal(0);
      const seen: number[] = [];
      const r1 = c.root((r) => r.spawn((sc) => {
        sc.shield();
        sc.suspend(new Promise(() => {}), () => {});
      }));
      c.root((r) => r.effect((cx) => { seen.push(cx.get(s)); }));
      c.dispose(r1);
      c.dispose(r1);
      c.set(s, 1);
      expect(seen).toEqual([0, 1]);
    });

  });

  describe("unshielded stale guard", () => {
    test("unshielded PENDING+needsUpdate marks FLAG_STALE so pull re-runs", async () => {
      const s1 = c.signal(1);
      const c1 = c.compute(s1, (val) => val * 2);
      let runs = 0;
      let resolve!: (value?: unknown) => void;

      /** Task depends on c1 (transitive dep of s1). */
      const t1 = c.task((cx) => {
        runs++;
        let val = cx.get(c1);
        return cx.suspend(new Promise((r) => { resolve = r; }), () => val);
      });
      await settle();
      expect(runs).toBe(1);

      /** Change s1 while task is loading. Task gets FLAG_PENDING.
       *  The old promise resolves — should be discarded (stale).
       *  After discarding, FLAG_STALE is set so the next pull re-runs. */
      c.set(s1, 2);
      resolve(void 0);
      await settle();

      /** Task is still loading (old activation discarded, FLAG_STALE set).
       *  Pulling triggers re-run → new activation with new promise. */
      expect(t1.is(Status.Loading)).toBe(true);
      c.peek(t1);
      expect(runs).toBe(2);

      /** Resolve the new activation. */
      resolve(void 0);
      await settle();
      expect(c.peek(t1)).toBe(4);
    });

    test("unshielded PENDING+needsUpdate with effect subscriber triggers re-run", async () => {
      const s1 = c.signal(1);
      const c1 = c.compute(s1, (val) => val * 2);
      let runs = 0;
      let resolve!: (value?: unknown) => void;
      let observed: number[] = [];

      /** Task depends on c1 (transitive dep of s1). */
      const t1 = c.task((cx) => {
        runs++;
        let val = cx.get(c1);
        return cx.suspend(new Promise((r) => { resolve = r; }), () => val);
      });
      await settle();

      /** Effect subscribes to the task — will trigger re-run. */
      c.effect((cx) => {
        if (!cx.loading(t1)) {
          observed.push(cx.get(t1)!);
        }
      });
      resolve(void 0);
      await settle();
      expect(observed).toEqual([2]);
      expect(runs).toBe(1);

      /** Change dep while loading. Effect ensures task re-runs. */
      c.set(s1, 2);
      resolve(void 0);
      await settle();
      resolve(void 0);
      await settle();
      expect(observed).toEqual([2, 4]);
      expect(runs).toBe(2);
    });
  });
});

describe("errors under a shield", () => {
  test("a compute's error read by an effect a shielded spawn owns goes to the spawn's handler", async () => {
    const s = c.signal(0);
    const seen: string[] = [];
    const gate = deferred();
    let child!: Effect;
    c.root((r) => {
      r.recover((err) => {
        seen.push("root:" + err.error);
      });
      const comp = r.compute((cx) => {
        const v = cx.get(s);
        if (v === 1) {
          throw "comp";
        }
        return v;
      });
      r.spawn((cx) => {
        cx.recover((err) => {
          seen.push("spawn:" + err.error);
        });
        child = cx.effect((cx2) => {
          cx2.get(comp);
        });
        cx.shield();
        cx.suspend(gate.promise, () => {});
      });
    });
    c.set(s, 1);
    expect(seen).toEqual(["spawn:comp"]);
    expect(child.is(Status.Disposed)).toBe(true);
    gate.resolve();
    await settle();
  });

  test("an unhandled error under a shield still reaches the writer", async () => {
    const s = c.signal(0);
    const gate = deferred();
    c.root((r) => {
      r.spawn((cx) => {
        cx.effect((cx2) => {
          if (cx2.get(s) === 1) {
            throw new Error("under shield");
          }
        });
        cx.shield();
        cx.suspend(gate.promise, () => {});
      });
    });
    const err = thrown(() => c.set(s, 1));
    expect(err).not.toBe(null);
    expect(err.type).toBe(Defect.Panic);
    expect(err.error.message).toBe("under shield");
    gate.resolve();
    await settle();
  });

  test("a shielded effect that fails: its cleanup's error on the teardown asks no handler and reaches the writer", () => {
    const s = c.signal(0);
    const seen: unknown[] = [];
    let eff!: Effect;
    c.root((r) => {
      r.recover((err) => {
        seen.push(err.error);
      });
      eff = r.effect((cx) => {
        if (cx.get(s) === 1) {
          // @ts-expect-error: a sync effect has no run in flight to shield
          cx.shield();
          cx.cleanup(() => {
            throw "cleanup";
          });
          throw "run";
        }
      });
    });
    const err = thrown(() => c.set(s, 1));
    expect(err.type).toBe(Defect.Panic);
    expect(errorsOf(err)).toEqual(["cleanup"]);
    expect(seen).toEqual(["run"]);
    expect(eff.is(Status.Disposed)).toBe(true);
  });

  test("a shielded spawn whose own handler takes its error runs again for the change that waited", async () => {
    const s = c.signal(0);
    const log: string[] = [];
    const ds = [deferred(), deferred()];
    c.root((r) => {
      r.spawn((cx) => {
        cx.shield();
        const v = cx.get(s);
        cx.recover((err) => log.push("rec " + err.error));
        cx.suspend(ds[v].promise, () => {
          log.push("done " + v);
        });
      });
    });
    c.set(s, 1);
    ds[0].reject("write failed");
    await settle();
    ds[1].resolve();
    await settle();
    expect(log).toEqual(["rec write failed", "done 1"]);
  });

  test("a shielded child that fails at creation, taken by its own handler, does not hold its owner", () => {
    const s = c.signal(0);
    const log: string[] = [];
    c.root((r) => {
      r.effect((cx) => {
        log.push("P" + cx.get(s));
        cx.effect((cx2) => {
          cx2.recover((err) => log.push("C:" + err.error));
          // @ts-expect-error: a sync effect has no run in flight to shield
          cx2.shield();
          throw "c" + c.peek(s);
        });
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["P0", "C:c0", "P1", "C:c1"]);
  });

  test("a shielded child whose deferred fn throws, taken by the root: the child goes, and the owner re-runs", () => {
    const s = c.signal(0);
    const log: string[] = [];
    let child!: Effect;
    c.root((r) => {
      r.recover((err) => log.push("root:" + err.error));
      r.effect((cx) => {
        log.push("P" + cx.get(s));
        child = cx.effect((cx2) => {
          // @ts-expect-error: a sync effect has no run in flight to shield
          cx2.shield();
          cx2.defer(() => {
            throw "fin";
          });
        });
      });
    });
    const first = child;
    expect(first!.is(Status.Disposed)).toBe(true);
    c.set(s, 1);
    expect(log).toEqual(["P0", "root:fin", "P1", "root:fin"]);
  });

});

describe("errors of a shielded tree's disposal", () => {
  test("they reach the caller in the order they happened: the in-flight deferred fn, the spawn's cleanup, the root's", () => {
    const r = c.root((r) => {
      r.cleanup(() => {
        throw "rootc";
      });
      r.spawn((cx) => {
        cx.shield();
        cx.defer(() => {
          throw "fin";
        });
        cx.cleanup(() => {
          throw "spc";
        });
        cx.suspend(never(), () => {});
      });
    });
    const err = thrown(() => c.dispose(r));
    expect(err.type).toBe(Defect.Panic);
    expect(errorsOf(err)).toEqual(["fin", "spc", "rootc"]);
    expect(r.is(Status.Disposed)).toBe(true);
    expect(unrelatedWrite()).toBe(null);
  });

  test("inside a batch: the batch fn goes on, and the batch throws the error at its end", () => {
    const log: string[] = [];
    const a = shieldedRoot(() => {
      throw "boom";
    });
    const err = thrown(() =>
      c.batch(() => {
        c.dispose(a);
        log.push("after dispose");
      })
    );
    expect(log).toEqual(["after dispose"]);
    expect(err.error).toBe("boom");
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("called from a new effect's first run at idle: the creation throws it, and nothing leaks into the next write", () => {
    const locked = shieldedRoot(() => {
      throw "root cleanup";
    });
    const err = thrown(() =>
      c.effect((c) => {
        c.dispose(locked);
      })
    );
    expect(locked.is(Status.Disposed)).toBe(true);
    expect(err.type).toBe(Defect.Panic);
    expect(err.error).toBe("root cleanup");
    expect(unrelatedWrite()).toBe(null);
  });

  test("of a root whose task a callback waiter elsewhere waits on: dispose() throws the waiter's PANIC", async () => {
    let task!: Task<number>;
    const owner = c.root((r) => {
      task = r.task((cx) => cx.suspend(never(), () => 1));
      r.spawn((cx) => {
        cx.shield();
        cx.suspend(never(), () => {});
      });
    });
    let waiter!: Spawn;
    c.root((r) => {
      waiter = r.spawn((cx) => {
        cx.suspend(task, () => {});
      });
    });
    await settle();
    const err = thrown(() => c.dispose(owner));
    expect(waiter.is(Status.Disposed)).toBe(true);
    expect(err.type).toBe(Defect.Panic);
    expect(err.error.message).toBe("Awaited task was disposed");
  });

  test("of a root whose task a waiter task elsewhere waits on: nothing is thrown, and the waiter recovers through onReject", () => {
    let W!: Task<unknown>;
    const R = c.root((r) => {
      const T = r.task((cx) => {
        cx.suspend(() => {});
      });
      /** Elsewhere: a tree of its own, made in the fn. */
      r.root((rB) => {
        W = rB.task((cx) => cx.suspend(T, (v: unknown) => v, () => "recovered"));
      });
      r.spawn((cx) => {
        cx.shield();
        cx.suspend(never(), () => {});
      });
    });
    expect(() => c.dispose(R)).not.toThrow();
    expect(R.is(Status.Disposed)).toBe(true);
    expect(c.peek(W)).toBe("recovered");
  });

});

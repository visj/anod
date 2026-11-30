import { describe, test, expect, isFatal, errorsOf, thrown, deferred } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { Effect, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


const never = () => new Promise(() => {});


/** A root held by a shielded spawn that never ends on its own. */
function lockedRoot(onCleanup: () => void) {
  return c.root((r) => {
    r.cleanup(onCleanup);
    r.spawn((cx) => {
      cx.shield(true);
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
 * c.shield(true) (D10, bugs/design/README.md): the activation runs to
 * completion. Its re-run and disposal, and those of every owner above
 * it, wait until it ends. A disposal that waits freezes its subtree.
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
        c.shield(true);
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
        c.shield(true);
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
        cx.shield(true);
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
          cx.shield(true);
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
      c.dispose(r, true);
    });

    test("a spawn that shields and returns without suspending re-runs on the next change", async () => {
      const s = c.signal(0);
      let runs = 0;
      c.spawn((cx) => {
        cx.get(s);
        cx.shield(true);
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
        cx.shield(true);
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
        cx.shield(true);
        cx.shield(true);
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

    test("a task's shield is soft, with or without true: its owner's disposal does not wait", async () => {
      const d = deferred();
      let t!: Task<unknown>;
      const r = c.root((r) => {
        t = r.task((cx) => {
          // @ts-expect-error: a task's shield() takes no argument; this pins that one is ignored
          cx.shield(true);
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
        cx.shield(true);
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
        cx.shield(true);
        runs++;
      });
      c.set(s, 1);
      expect(runs).toBe(2);
    });

    test("a sync effect that shields is disposed with its owner: its cleanup runs", () => {
      let cleaned = 0;
      const r = c.root((r) => {
        r.effect((cx) => {
          cx.shield(true);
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
    test("an owner's re-run waits for a shielded child", async () => {
      const route = c.signal("a");
      const log: string[] = [];
      const saves: Deferred<unknown>[] = [];
      c.root((r) => {
        r.effect((cx) => {
          const page = cx.get(route);
          log.push("page:" + page);
          cx.spawn((sc) => {
            sc.shield(true);
            const d = deferred();
            saves.push(d);
            sc.suspend(d.promise, () => {
              log.push("saved:" + page);
            });
          });
        });
      });
      c.set(route, "b");
      expect(log).toEqual(["page:a"]);
      saves[0].resolve();
      await settle();
      expect(log).toEqual(["page:a", "saved:a", "page:b"]);
    });

    test("an owner's re-run that waited for a shielded child runs once, with the last value", async () => {
      const s = c.signal(1);
      const ds: Deferred<unknown>[] = [];
      const log: string[] = [];
      const r = c.root((r) => {
        r.effect((cx) => {
          const v = cx.get(s);
          log.push("owner " + v);
          cx.spawn((sc) => {
            sc.shield(true);
            const d = deferred();
            ds.push(d);
            sc.cleanup(() => log.push("cleanup " + v));
            sc.suspend(d.promise, () => {
              log.push("done " + v);
            });
          });
        });
      });
      c.set(s, 2);
      c.set(s, 3);
      expect(log).toEqual(["owner 1"]);
      ds[0].resolve();
      await settle();
      expect(log).toEqual(["owner 1", "done 1", "cleanup 1", "owner 3"]);
      expect(ds.length).toBe(2);
      c.dispose(r, true);
    });

    test("siblings keep updating while a shield is active", async () => {
      const s = c.signal(0);
      const seen: number[] = [];
      const d = deferred();
      c.root((r) => {
        r.spawn((sc) => {
          sc.shield(true);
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

    test("a nested owner's re-run waits; its sibling still updates", async () => {
      const a = c.signal(0);
      const b = c.signal(0);
      const log: string[] = [];
      const d = deferred();
      c.root((r) => {
        r.effect((cx) => {
          log.push("held:" + cx.get(a));
          cx.spawn((sc) => {
            sc.shield(true);
            sc.suspend(d.promise, () => {});
          });
        });
        r.effect((cx) => {
          log.push("free:" + cx.get(b));
        });
      });
      c.set(a, 1);
      c.set(b, 1);
      expect(log).toEqual(["held:0", "free:0", "free:1"]);
      d.resolve();
      await settle();
      expect(log).toEqual(["held:0", "free:0", "free:1", "held:1"]);
    });
  });

  describe("dispose while shielded", () => {
    test("disposal waits for the shield, then tears down children first", async () => {
      const order: string[] = [];
      const d = deferred();
      const r1 = c.root((r) => {
        r.cleanup(() => order.push("root cleanup"));
        r.spawn((cx) => {
          cx.cleanup(() => order.push("spawn cleanup"));
          cx.shield(true);
          order.push("start");
          cx.suspend(d.promise, () => {
            order.push("end");
          });
        });
      });
      c.dispose(r1);
      expect(order).toEqual(["start"]);
      expect(r1.is(Status.Disposed)).toBe(false);
      d.resolve();
      await settle();
      expect(order).toEqual(["start", "end", "spawn cleanup", "root cleanup"]);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("disposal waits for every shield under the owner", async () => {
      const order: string[] = [];
      const a = deferred();
      const b = deferred();
      const r1 = c.root((r) => {
        r.cleanup(() => order.push("root cleanup"));
        r.spawn((cx) => {
          cx.shield(true);
          cx.suspend(a.promise, () => {
            order.push("a");
          });
        });
        r.spawn((cx) => {
          cx.shield(true);
          cx.suspend(b.promise, () => {
            order.push("b");
          });
        });
      });
      c.dispose(r1);
      a.resolve();
      await settle();
      expect(order).toEqual(["a"]);
      expect(r1.is(Status.Disposed)).toBe(false);
      b.resolve();
      await settle();
      expect(order).toEqual(["a", "b", "root cleanup"]);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("a shielded owner whose run ends first stays held by a shielded child", async () => {
      const order: string[] = [];
      const outer = deferred();
      const inner = deferred();
      const r1 = c.root((r) => {
        r.cleanup(() => order.push("root cleanup"));
        r.spawn((sc) => {
          sc.cleanup(() => order.push("outer cleanup"));
          sc.shield(true);
          sc.spawn((cc) => {
            cc.shield(true);
            cc.suspend(inner.promise, () => {
              order.push("inner");
            });
          });
          sc.suspend(outer.promise, () => {
            order.push("outer");
          });
        });
      });
      c.dispose(r1);
      outer.resolve();
      await settle();
      expect(order).toEqual(["outer"]);
      expect(r1.is(Status.Disposed)).toBe(false);
      inner.resolve();
      await settle();
      expect(order).toEqual(["outer", "inner", "outer cleanup", "root cleanup"]);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("a shielded child whose run ends first leaves its shielded owner held", async () => {
      const order: string[] = [];
      const outer = deferred();
      const inner = deferred();
      const r1 = c.root((r) => {
        r.cleanup(() => order.push("root cleanup"));
        r.spawn((sc) => {
          sc.cleanup(() => order.push("outer cleanup"));
          sc.shield(true);
          sc.spawn((cc) => {
            cc.shield(true);
            cc.suspend(inner.promise, () => {
              order.push("inner");
            });
          });
          sc.suspend(outer.promise, () => {
            order.push("outer");
          });
        });
      });
      c.dispose(r1);
      inner.resolve();
      await settle();
      expect(order).toEqual(["inner"]);
      expect(r1.is(Status.Disposed)).toBe(false);
      outer.resolve();
      await settle();
      expect(order).toEqual(["inner", "outer", "outer cleanup", "root cleanup"]);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("the subtree is frozen while the disposal waits", async () => {
      const s = c.signal(0);
      const seen: number[] = [];
      let cleaned = false;
      const d = deferred();
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.shield(true);
          sc.suspend(d.promise, () => {});
        });
        r.effect((cx) => {
          seen.push(cx.get(s));
          cx.cleanup(() => { cleaned = true; });
        });
      });
      c.dispose(r1);
      c.set(s, 1);
      expect(seen).toEqual([0]);
      expect(cleaned).toBe(false);
      d.resolve();
      await settle();
      expect(seen).toEqual([0]);
      expect(cleaned).toBe(true);
    });

    test("a shielded node that releases under a frozen subtree doesn't re-run", async () => {
      const s = c.signal(0);
      let runs = 0;
      const a = deferred();
      const b = deferred();
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          runs++;
          sc.get(s);
          sc.shield(true);
          sc.suspend(a.promise, () => {});
        });
        r.spawn((sc) => {
          sc.shield(true);
          sc.suspend(b.promise, () => {});
        });
      });
      c.set(s, 1);
      c.dispose(r1);
      a.resolve();
      await settle();
      expect(runs).toBe(1);
      expect(r1.is(Status.Disposed)).toBe(false);
      b.resolve();
      await settle();
      expect(runs).toBe(1);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("the shielded step reads and creates children after its owner is disposed", async () => {
      const s = c.signal(1);
      const d = deferred();
      const log: string[] = [];
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.shield(true);
          sc.suspend(d.promise, () => {
            log.push("read:" + sc.get(s));
            sc.effect((cx) => {
              log.push("child");
              cx.cleanup(() => log.push("child cleanup"));
            });
          });
        });
      });
      c.dispose(r1);
      d.resolve();
      await settle();
      expect(log).toEqual(["read:1", "child", "child cleanup"]);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("disposing the shielded spawn itself waits for its activation", async () => {
      const d = deferred();
      let spawn!: Spawn;
      let cleaned = 0;
      const r1 = c.root((r) => {
        spawn = r.spawn((sc) => {
          sc.cleanup(() => cleaned++);
          sc.shield(true);
          sc.suspend(d.promise, () => {});
        });
      });
      c.dispose(spawn);
      expect(spawn.is(Status.Disposed)).toBe(false);
      expect(cleaned).toBe(0);
      d.resolve();
      await settle();
      expect(spawn.is(Status.Disposed)).toBe(true);
      expect(cleaned).toBe(1);
      /** The root lives on, and its own teardown doesn't reach the spawn again. */
      c.dispose(r1);
      expect(cleaned).toBe(1);
    });

    test("a graceful dispose doesn't abort the controller", async () => {
      const d = deferred();
      let ctrl!: AbortController;
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.shield(true);
          ctrl = sc.controller();
          sc.suspend(d.promise, () => {});
        });
      });
      c.dispose(r1);
      expect(ctrl.signal.aborted).toBe(false);
      d.resolve();
      await settle();
      expect(ctrl.signal.aborted).toBe(true);
    });

    test("a shielded node created after the freeze doesn't re-run when it releases", async () => {
      const s = c.signal(0);
      const a = deferred();
      const b = deferred();
      const hold = deferred();
      let runs = 0;
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.shield(true);
          sc.suspend(a.promise, () => {
            /** Created after the disposal froze the subtree: frozen with it. */
            sc.spawn((inner) => {
              runs++;
              inner.get(s);
              inner.shield(true);
              inner.suspend(b.promise, () => {});
            });
          });
        });
        r.spawn((sc) => {
          sc.shield(true);
          sc.suspend(hold.promise, () => {});
        });
      });
      c.dispose(r1);
      a.resolve();
      await settle();
      expect(runs).toBe(1);
      c.set(s, 1);
      b.resolve();
      await settle();
      expect(runs).toBe(1);
      expect(r1.is(Status.Disposed)).toBe(false);
      hold.resolve();
      await settle();
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("an effect that shields and throws on a re-run is still disposed", () => {
      const s = c.signal(0);
      let cleaned = 0;
      c.root((r) => {
        r.recover(() => true);
        r.effect((cx) => {
          cx.cleanup(() => cleaned++);
          if (cx.get(s) > 0) {
            cx.shield(true);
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
          cx.shield(true);
          throw new Error("boom");
        });
      });
      expect(cleaned).toBe(1);
    });
  });

  describe("dispose(true)", () => {
    test("ends the shield: aborts, cleans up, drops the continuation", async () => {
      const d = deferred();
      let ctrl!: AbortController;
      let cleaned = false;
      let resumed = false;
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.cleanup(() => { cleaned = true; });
          sc.shield(true);
          ctrl = sc.controller();
          sc.suspend(d.promise, () => {
            resumed = true;
          });
        });
      });
      c.dispose(r1, true);
      expect(ctrl.signal.aborted).toBe(true);
      expect(cleaned).toBe(true);
      expect(r1.is(Status.Disposed)).toBe(true);
      d.resolve();
      await settle();
      expect(resumed).toBe(false);
    });

    test("escalates a graceful dispose that is waiting", async () => {
      let ctrl!: AbortController;
      let cleaned = 0;
      const r1 = c.root((r) => {
        r.spawn((sc) => {
          sc.cleanup(() => cleaned++);
          sc.shield(true);
          ctrl = sc.controller();
          /** Waits for its own abort, which a graceful dispose never sends. */
          sc.suspend(new Promise<Event>((res) => {
            ctrl.signal.addEventListener("abort", res, { once: true });
          }), () => {});
        });
      });
      c.dispose(r1);
      await settle();
      expect(cleaned).toBe(0);
      c.dispose(r1, true);
      expect(ctrl.signal.aborted).toBe(true);
      expect(cleaned).toBe(1);
      await settle();
      expect(cleaned).toBe(1);
    });

    test("forcing a child releases an owner waiting on it", async () => {
      let spawn!: Spawn;
      let rootCleaned = false;
      const r1 = c.root((r) => {
        r.cleanup(() => { rootCleaned = true; });
        spawn = r.spawn((sc) => {
          sc.shield(true);
          sc.suspend(new Promise(() => {}), () => {});
        });
      });
      c.dispose(r1);
      expect(rootCleaned).toBe(false);
      c.dispose(spawn, true);
      expect(spawn.is(Status.Disposed)).toBe(true);
      expect(rootCleaned).toBe(true);
      expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("breaks a cycle through a child's cleanup", async () => {
      const g = deferred();
      let childCleaned = false;
      let finished = false;
      const r1 = c.root((r) => r.spawn((sc) => {
        sc.shield(true);
        sc.effect((child) => child.cleanup(() => {
          childCleaned = true;
          g.resolve();
        }));
        sc.suspend(g.promise, () => {
          finished = true;
        });
      }));
      c.dispose(r1);
      await settle();
      expect(childCleaned).toBe(false);
      c.dispose(r1, true);
      expect(childCleaned).toBe(true);
      await settle();
      expect(finished).toBe(false);
    });

    test("leaves unrelated reactive work running", async () => {
      const s = c.signal(0);
      const seen: number[] = [];
      const r1 = c.root((r) => r.spawn((sc) => {
        sc.shield(true);
        sc.suspend(new Promise(() => {}), () => {});
      }));
      c.root((r) => r.effect((cx) => { seen.push(cx.get(s)); }));
      c.dispose(r1);
      c.dispose(r1, true);
      c.set(s, 1);
      expect(seen).toEqual([0, 1]);
    });

    /**
     * A shielded spawn waiting on a task of its own root: the root's
     * disposal waits for the shield, so the task stays alive and the
     * spawn is never rejected, an accepted deadlock. dispose(true) ends
     * it: the continuation is dropped, and only the cleanup runs.
     */
    test("ends a shielded waiter on a task of its own root, which a plain dispose waits for forever", async () => {
      const seen: string[] = [];
      let spawn!: Spawn;
      let task!: Task<never>;
      const r = c.root((r) => {
        const go = r.signal(0);
        /** Made before the task, so the root's teardown reaches the task first. */
        spawn = r.spawn((cx) => {
          if (cx.get(go) === 0) {
            return;
          }
          cx.shield(true);
          cx.cleanup(() => seen.push("cleanup"));
          cx.suspend(task, () => {
            seen.push("body finished");
          }, () => {
            seen.push("catch");
          });
        });
        task = r.task((cx) => cx.suspend(never() as Promise<never>, (v) => v));
        r.set(go, 1);
      });
      await settle();
      c.dispose(r);
      await settle();
      expect(seen).toEqual([]);
      expect(task.is(Status.Disposed)).toBe(false);
      c.dispose(r, true);
      await settle();
      expect(seen).toEqual(["cleanup"]);
      expect(spawn.is(Status.Disposed)).toBe(true);
      expect(task.is(Status.Disposed)).toBe(true);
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
          observed.push(cx.get(t1));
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
        cx.shield(true);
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
        cx.shield(true);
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
          cx.shield(true);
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

  test("a shielded spawn whose own handler takes its error replays the change that waited", async () => {
    const s = c.signal(0);
    const log: string[] = [];
    const ds = [deferred(), deferred()];
    c.root((r) => {
      r.spawn((cx) => {
        cx.shield(true);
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

  test("a shielded spawn whose own handler declines a failure of what it waits on: the root takes it, and the owner's waiting re-run follows", async () => {
    const s = c.signal(0);
    const log: string[] = [];
    let fail!: (reason?: unknown) => void;
    c.root((r) => {
      r.recover((err) => log.push("root:" + err.error));
      r.effect((cx) => {
        log.push("P" + cx.get(s));
        if (c.peek(s) === 0) {
          cx.spawn((cx2) => {
            cx2.shield(true);
            cx2.recover((err) => {
              log.push("own:" + err.error);
              throw err;
            });
            cx2.suspend(new Promise((_, j) => (fail = j)), () => {});
          });
        }
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["P0"]);
    fail("late");
    await settle();
    expect(log).toEqual(["P0", "own:late", "root:late", "P1"]);
  });

  test("a shielded spawn that fails while its root's disposal waits: its handler rolls back, then the disposal ends, nothing thrown", async () => {
    const log: string[] = [];
    const d = deferred();
    const r = c.root((r) => {
      r.cleanup(() => log.push("root cleanup"));
      r.spawn((cx) => {
        cx.shield(true);
        cx.finalize(() => log.push("fin"));
        cx.recover((err) => log.push("rolled back " + err.error));
        cx.suspend(d.promise, () => {
          log.push("committed");
        });
      });
    });
    c.dispose(r);
    expect(r.is(Status.Disposed)).toBe(false);
    d.reject("dup key");
    await settle();
    expect(log).toEqual(["fin", "rolled back dup key", "root cleanup"]);
    expect(r.is(Status.Disposed)).toBe(true);
  });

  test("a shielded child that fails at creation, taken by its own handler, does not hold its owner", () => {
    const s = c.signal(0);
    const log: string[] = [];
    c.root((r) => {
      r.effect((cx) => {
        log.push("P" + cx.get(s));
        cx.effect((cx2) => {
          cx2.recover((err) => log.push("C:" + err.error));
          cx2.shield(true);
          throw "c" + c.peek(s);
        });
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["P0", "C:c0", "P1", "C:c1"]);
  });

  test("a shielded child whose finalizer throws, taken by the root: the child goes, and the owner re-runs", () => {
    const s = c.signal(0);
    const log: string[] = [];
    let child!: Effect;
    c.root((r) => {
      r.recover((err) => log.push("root:" + err.error));
      r.effect((cx) => {
        log.push("P" + cx.get(s));
        child = cx.effect((cx2) => {
          cx2.shield(true);
          cx2.finalize(() => {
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

  test("reject() of a shielded spawn whose owner's re-run waits for it: it throws the run's error, the cleanup's behind", () => {
    let rej!: (error: unknown) => void;
    const s = c.signal(0);
    const log: string[] = [];
    c.root((r) => {
      r.effect((cx) => {
        log.push("E" + cx.get(s));
        cx.spawn((c2) => {
          c2.shield(true);
          c2.cleanup(() => {
            throw "cleanup-err";
          });
          c2.suspend((res, reject) => {
            rej = reject;
          });
        });
      });
    });
    c.set(s, 1);
    const reject = rej;
    const err = thrown(() => reject!("run-err"));
    expect(log).toEqual(["E0", "E1"]);
    expect(errorsOf(err)).toEqual(["run-err", "cleanup-err"]);
  });

  /** The failed node's cleanup error asks no handler; its disposal
   *  waited for the child's shield, so the caller is the shield's
   *  release, a microtask: it is an unhandled rejection. */
  test("a node that fails while a child shields: its cleanup's error reaches the platform once the shield ends", () => {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script = `
      import { c, Status } from ${JSON.stringify(src)};
      let rejected = null;
      process.on("unhandledRejection", (r) => { rejected = r && r.error !== undefined ? r.error : String(r); });
      const log = [];
      let release;
      let eff;
      c.root((r) => {
        r.recover((err) => {
          log.push("root:" + err.error);
        });
        eff = r.effect((cx) => {
          cx.cleanup(() => {
            log.push("cleanup");
            throw "cleanup";
          });
          cx.spawn((cx2) => {
            cx2.shield(true);
            cx2.suspend(new Promise((r) => (release = r)), () => {
              log.push("child done");
            });
          });
          throw "fails";
        });
      });
      const held = eff.is(Status.Disposed);
      release();
      setTimeout(() => {
        console.log(JSON.stringify({ log, rejected, held, disposed: eff.is(Status.Disposed) }));
      }, 20);
    `;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const res = JSON.parse(spawnSync(process.execPath, args, { encoding: "utf8" }).stdout.trim());
    expect(res.held).toBe(false);
    expect(res.disposed).toBe(true);
    expect(res.log).toEqual(["root:fails", "child done", "cleanup"]);
    expect(res.rejected).toBe("cleanup");
  });
});

describe("c.fatal() and shields", () => {
  test("a sibling's c.fatal() ends a shield in flight: its controller is aborted, its cleanup runs, it never resumes", async () => {
    const s = c.signal(0);
    const log: string[] = [];
    let ctrl!: AbortController;
    const gate = deferred();
    const a = c.root((r) => {
      r.spawn((cx) => {
        cx.shield(true);
        ctrl = cx.controller();
        cx.cleanup(() => log.push("cleanup aborted=" + ctrl.signal.aborted));
        cx.suspend(gate.promise, () => {
          log.push("resumed");
        });
      });
      r.effect((cx) => {
        if (cx.get(s) === 1) {
          cx.fatal("sibling ends");
        }
      });
    });
    const err = thrown(() => c.set(s, 1));
    expect(errorsOf(err)).toEqual(["sibling ends"]);
    expect(a.is(Status.Disposed)).toBe(true);
    gate.resolve();
    await settle();
    expect(log).toEqual(["cleanup aborted=true"]);
  });

  test("c.fatal() on a root whose plain dispose() waits for a shield: the tree goes at once", async () => {
    const log: string[] = [];
    const gate = deferred();
    /** Code of the tree's that runs at idle, as a listener would. */
    let end!: (val: unknown) => never;
    const a = c.root((r) => {
      r.cleanup(() => log.push("root cleanup"));
      end = (val) => r.fatal(val);
      r.spawn((cx) => {
        cx.shield(true);
        cx.suspend(gate.promise, () => {
          log.push("resumed");
        });
      });
    });
    c.dispose(a);
    expect(a.is(Status.Disposed)).toBe(false);
    const err = thrown(() => end("now"));
    expect(isFatal(err)).toBe(true);
    expect(a.is(Status.Disposed)).toBe(true);
    expect(log).toEqual(["root cleanup"]);
    gate.resolve();
    await settle();
    expect(log).toEqual(["root cleanup"]);
  });

  test("a shielded effect whose fn ends another tree: its shield ends, and it re-runs on the next change", () => {
    const s = c.signal(0);
    /** The other tree ends itself when the effect asks it to. */
    const kill = c.signal(false);
    const other = c.root((r) => {
      r.effect((cx) => {
        if (cx.get(kill)) {
          cx.fatal("other");
        }
      });
    });
    const log: string[] = [];
    let eff!: Effect;
    const a = c.root((r) => {
      eff = r.effect((cx) => {
        const v = cx.get(s);
        log.push("run" + v);
        if (v === 1) {
          cx.shield(true);
          cx.set(kill, true);
        }
      });
    });
    const err = thrown(() => c.set(s, 1));
    expect(isFatal(err)).toBe(true);
    expect(other.is(Status.Disposed)).toBe(true);
    c.set(s, 2);
    expect(log).toEqual(["run0", "run1", "run2"]);
    c.dispose(a);
    expect(a.is(Status.Disposed)).toBe(true);
    expect(eff.is(Status.Disposed)).toBe(true);
  });
});

describe("dispose(true) errors", () => {
  test("they reach the caller in the order they happened: the in-flight finalizer, the spawn's cleanup, the root's", () => {
    const r = c.root((r) => {
      r.cleanup(() => {
        throw "rootc";
      });
      r.spawn((cx) => {
        cx.shield(true);
        cx.finalize(() => {
          throw "fin";
        });
        cx.cleanup(() => {
          throw "spc";
        });
        cx.suspend(never(), () => {});
      });
    });
    const err = thrown(() => c.dispose(r, true));
    expect(err.type).toBe(Defect.Panic);
    expect(errorsOf(err)).toEqual(["fin", "spc", "rootc"]);
    expect(r.is(Status.Disposed)).toBe(true);
    expect(unrelatedWrite()).toBe(null);
  });

  test("inside a batch: the batch fn goes on, and the batch throws the error at its end", () => {
    const log: string[] = [];
    const a = lockedRoot(() => {
      throw "boom";
    });
    const err = thrown(() =>
      c.batch(() => {
        c.dispose(a, true);
        log.push("after dispose");
      })
    );
    expect(log).toEqual(["after dispose"]);
    expect(err.error).toBe("boom");
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("after a plain dispose() that waited: the teardown error reaches the handler once", () => {
    const seen: unknown[] = [];
    const a = c.root((r) => {
      r.recover((err) => seen.push(err.error));
      r.spawn((cx) => {
        cx.shield(true);
        cx.cleanup(() => {
          throw "boom";
        });
        cx.suspend(never(), () => {});
      });
    });
    expect(() => c.dispose(a)).not.toThrow();
    expect(a.is(Status.Disposed)).toBe(false);
    expect(() => c.dispose(a, true)).not.toThrow();
    expect(seen).toEqual(["boom"]);
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("called from a new effect's first run at idle: the creation throws it, and nothing leaks into the next write", () => {
    const locked = lockedRoot(() => {
      throw "root cleanup";
    });
    const err = thrown(() =>
      c.effect((c) => {
        c.dispose(locked, true);
      })
    );
    expect(locked.is(Status.Disposed)).toBe(true);
    expect(err.type).toBe(Defect.Panic);
    expect(err.error).toBe("root cleanup");
    expect(unrelatedWrite()).toBe(null);
  });

  test("of a root whose task a callback waiter elsewhere waits on: dispose(true) throws the waiter's PANIC", async () => {
    let task!: Task<number>;
    const owner = c.root((r) => {
      task = r.task((cx) => cx.suspend(never(), () => 1));
      r.spawn((cx) => {
        cx.shield(true);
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
    const err = thrown(() => c.dispose(owner, true));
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
        cx.shield(true);
        cx.suspend(never(), () => {});
      });
    });
    expect(() => c.dispose(R, true)).not.toThrow();
    expect(R.is(Status.Disposed)).toBe(true);
    expect(c.peek(W)).toBe("recovered");
  });

  test("a cleanup that resolves another node, then a cleanup that calls c.fatal(): dispose(true) throws the Fatal", () => {
    const log: string[] = [];
    let resolveB!: (value: unknown) => void;
    const b = c.root((r) => {
      r.spawn((cx) => {
        cx.suspend((res) => {
          resolveB = res;
        });
      });
      r.spawn(() => { });
    });
    const a = c.root((r) => {
      r.cleanup(() => {
        log.push("fatal");
        r.fatal("x");
      });
      r.cleanup(() => {
        log.push("resolve");
        resolveB(1);
      });
      r.spawn((cx) => {
        cx.shield(true);
        cx.suspend(never(), () => {});
      });
    });
    const err = thrown(() => c.dispose(a, true));
    expect(log).toEqual(["resolve", "fatal"]);
    expect(isFatal(err)).toBe(true);
    expect(errorsOf(err)).toEqual(["x"]);
    expect(a.is(Status.Disposed)).toBe(true);
    expect(b.is(Status.Disposed)).toBe(false);
    expect(unrelatedWrite()).toBe(null);
  });
});

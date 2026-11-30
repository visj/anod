import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { Compute, Root, RootContext, Spawn, SpawnReader, Step, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** A promise that never settles. A task suspended on it loads forever. */
const never = () => new Promise<never>(() => { });

/** What waitOnTask's body gets: the spawn's context, the task, and the spawn. */
type WaitBody = (cx: SpawnReader, task: Task<never>, me: () => Spawn) => void | PromiseLike<unknown> | Step<unknown>;

/**
 * Builds, in root r, a spawn that waits on a task that loads forever,
 * with `body(cx, task, me)` as its waiting code. The creation order
 * decides which of the two the owner disposes first (the last created
 * goes first):
 *
 *   taskFirst = true:   the spawn is disposed first, then the task
 *   taskFirst = false:  the task is disposed first, then the spawn
 *
 * With taskFirst false the spawn's first run only reads `go`; creating
 * the task and writing `go` runs it again, and that run calls `body`.
 */
function waitOnTask(r: RootContext, taskFirst: boolean, body: WaitBody) {
  let task: Task<never> | null = null;
  let spawn: Spawn | null = null;
  const go = r.signal(0);
  if (taskFirst) {
    task = r.task((cx) => cx.suspend(never(), (v) => v));
  }
  spawn = r.spawn((cx) => {
    cx.get(go);
    if (task !== null) {
      return body(cx, task, () => spawn!);
    }
  });
  if (!taskFirst) {
    task = r.task((cx) => cx.suspend(never(), (v) => v));
    r.set(go, 1);
  }
  return { task: task!, spawn };
}

describe("channel cleanup", () => {
  test("resetChannel clears responds when res1 was already resolved", async () => {
    /**
     * Scenario: a spawn awaits two tasks via the array path.
     * taskA goes to _res1, taskB goes to _responds.
     * taskA settles first → _res1 is cleared by resolveWaiters.
     * Then the spawn is invalidated and re-runs.
     * resetChannel must clear _responds (taskB) even though
     * _res1 is null, otherwise taskB still references the
     * stale activation.
     */
    let resolveA!: (value: number) => void, resolveB!: (value: number) => void;
    const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
    const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
    await settle();

    const s1 = c.signal(1);
    let runs = 0;

    c.spawn((cx) => {
      runs++;
      cx.get(s1);
      /** Array suspend: taskA → _res1, taskB → _responds. */
      cx.suspend([taskA, taskB], (results) => { });
    });
    await settle();
    expect(runs).toBe(1);

    /** Settle taskA first. The spawn's _res1 is cleared by
     *  resolveWaiters, but _responds still has taskB. */
    resolveA(10);
    await settle();

    /** Invalidate the spawn. resetChannel must detect that
     *  _responds is non-null and call clearChannel, removing
     *  the spawn from taskB's waiter list. */
    c.set(s1, 2);
    await settle();
    expect(runs).toBe(2);

    /** Now settle taskB for the OLD activation. Since the spawn
     *  was properly removed from taskB's waiters, this should
     *  NOT crash or deliver to the stale activation. */
    resolveB(20);
    await settle();

    /** Settle both for the new activation. */
    resolveA(100);
    await settle();
    resolveB(200);
    await settle();
  });

  test("compute dispose clears responds when res1 was already settled", async () => {
    /**
     * A task awaits two other tasks. TaskA settles first, clearing
     * _res1 via clearRespond. Then the awaiting task is disposed.
     * _dispose must still clear _responds (taskB's waiter entry).
     */
    let resolveA!: (value: number) => void, resolveB!: (value: number) => void;
    const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
    const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
    await settle();

    const awaiter = c.task((cx) => {
      return cx.suspend([taskA, taskB], ([a, b]) => {
        return a + b;
      });
    });
    await settle();

    /** Settle taskA — clears _res1 on the awaiter's channel. */
    resolveA(10);
    await settle();

    /** Dispose the awaiter. _res1 is null but _responds has taskB. */
    c.dispose(awaiter);

    /** TaskB settles — should not crash or deliver to dead node. */
    resolveB(20);
    await settle();
  });

  test("effect dispose clears responds when res1 was already settled", async () => {
    /**
     * A spawn awaits two tasks. TaskA settles first, clearing
     * _res1. Then the parent root is disposed. Effect._dispose
     * must still clear _responds (taskB's waiter entry).
     */
    let resolveA!: (value: number) => void, resolveB!: (value: number) => void;
    const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
    const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
    await settle();

    const r = c.root((r) => {
      r.spawn((cx) => {
        cx.suspend([taskA, taskB], ([a, b]) => { });
      });
    });
    await settle();

    /** Settle taskA — clears _res1 on the spawn's channel. */
    resolveA(10);
    await settle();

    /** Dispose the root — spawn's _res1 is null but _responds has taskB. */
    c.dispose(r);

    /** TaskB settles — should not crash. */
    resolveB(20);
    await settle();
  });

  test("chained suspend(task): invalidation before settlement cleans up correctly", async () => {
    /**
     * A spawn awaits taskA, then taskB sequentially. A dep changes
     * while the spawn is waiting for taskA, causing a re-run.
     * resetChannel removes the old waiter. When the tasks settle,
     * they deliver to the current (new) activation. Only one
     * result should be produced.
     */
    const s1 = c.signal(1);
    let resolveA!: (value: unknown) => void, resolveB!: (value: unknown) => void;

    const taskA = c.task((cx) => cx.suspend(new Promise((r) => { resolveA = r; }), (v) => v));
    const taskB = c.task((cx) => cx.suspend(new Promise((r) => { resolveB = r; }), (v) => v));
    await settle();

    let observed: string[] = [];
    let runs = 0;
    c.spawn((cx) => {
      runs++;
      cx.get(s1);
      cx.suspend(taskA, (a) => {
        cx.suspend(taskB, (b) => {
          observed.push(a + ":" + b);
        });
      });
    });
    await settle();
    expect(runs).toBe(1);

    /** Invalidate the spawn while it's waiting for taskA.
     *  resetChannel removes the old waiter. Spawn re-runs. */
    c.set(s1, 2);
    await settle();
    expect(runs).toBe(2);

    /** Settle both tasks. The current activation receives them. */
    resolveA(10);
    await settle();
    resolveB(20);
    await settle();

    /** One result from the current activation. */
    expect(observed).toEqual(["10:20"]);
    expect(runs).toBe(2);
  });

  test("array suspend: invalidation during stepArray walk cleans up correctly", async () => {
    /**
     * A spawn awaits [taskA, taskB] via array suspend. A dep changes
     * while waiting. resetChannel removes old waiters. When the
     * tasks settle, the current activation's stepArray walk proceeds.
     */
    const s1 = c.signal(1);
    let resolveA!: (value: number) => void, resolveB!: (value: number) => void;
    const taskA = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveA = r; }), (v) => v));
    const taskB = c.task((cx) => cx.suspend(new Promise<number>((r) => { resolveB = r; }), (v) => v));
    await settle();

    let observed: string[] = [];
    let runs = 0;
    c.spawn((cx) => {
      runs++;
      cx.get(s1);
      cx.suspend([taskA, taskB], (results) => {
        observed.push(results[0] + ":" + results[1]);
      });
    });
    await settle();
    expect(runs).toBe(1);

    /** Invalidate spawn while waiting. */
    c.set(s1, 2);
    await settle();
    expect(runs).toBe(2);

    /** Settle both tasks. Current activation receives them. */
    resolveA(10);
    await settle();
    resolveB(20);
    await settle();

    /** One result from the current activation. */
    expect(observed).toEqual(["10:20"]);
  });
});

describe("waiters of a disposed task", () => {
  test("a spawn and the task it waits on, torn down by one disposal: the spawn is not told", async () => {
    let release!: (value: number) => void;
    const got: (string | number)[] = [];
    const r = c.root((r) => {
      r.recover((e) => got.push("root", e.type));
      const t = r.task((cx) => cx.suspend(new Promise<number>((res) => (release = res)), (v) => v));
      r.spawn((cx) => {
        cx.recover((e) => got.push("own", e.type));
        cx.suspend(t, () => {
          got.push("resumed");
        });
      });
    });
    c.dispose(r);
    release(1);
    await settle();
    expect(got).toEqual([]);
  });

  /**
   * The creation order does not change what the spawn sees.
   *
   * Task created first:
   *
   *     dispose(r)
   *       └─ dispose spawn          ← last created, goes first
   *            removes its waiter entry from the task's list
   *       └─ dispose task           nothing left to reject
   *
   * Task created second:
   *
   *     dispose(r)
   *       └─ dispose task           ← last created, goes first
   *            the spawn's rejection is queued
   *       └─ dispose spawn
   *       teardown finished → the queued rejection finds the spawn
   *            disposed, and skips it
   */
  test("a spawn and the task it waits on, torn down by one disposal: the spawn is not told, whichever was created first", async () => {
    const observed: Record<string, string[]> = {};
    for (const taskFirst of [true, false]) {
      const seen: string[] = [];
      const r = c.root((r) => {
        waitOnTask(r, taskFirst, (cx, task, me) => {
          cx.suspend(task, () => {
            seen.push("resumed");
          }, () => {
            seen.push("onReject ran (spawn disposed: " + me().is(Status.Disposed) + ")");
          });
        });
      });
      await settle();
      c.dispose(r);
      await settle();
      observed[taskFirst ? "task created first" : "task created second"] = seen;
    }
    expect(observed).toEqual({ "task created first": [], "task created second": [] });
  });

  /**
   * A waiter with no onReject fails its run, and the error would go up
   * to the root. The rejection waits for the end of the teardown, where
   * the spawn is disposed and skipped:
   *
   *     dispose(r)
   *       └─ dispose task → the spawn's rejection is queued
   *       └─ dispose spawn
   *       teardown finished → the spawn is disposed → skipped
   */
  test("a root's recover is not asked about the rejection its own teardown queues", async () => {
    const seen: string[] = [];
    const r = c.root((r) => {
      r.recover((err) => {
        seen.push("root recover: " + (err.error as Error).message);
        return true;
      });
      waitOnTask(r, false, (cx, task) => {
        cx.suspend(task, () => { });
      });
    });
    await settle();
    try {
      c.dispose(r);
    } catch (err) {
      seen.push("dispose threw: " + (err instanceof Defect ? err.error : err));
    }
    await settle();
    expect(seen).toEqual([]);
  });

  /**
   * The task lives in its own root, next to a sentinel compute created
   * before it, so the sentinel is the last node the teardown disposes.
   * Two spawns in another root wait on the task:
   *
   *     dispose(taskRoot)
   *       └─ dispose task → both rejections queued
   *       └─ dispose sentinel        ← teardown complete
   *       drain: the first spawn's onReject runs, and the second
   *              spawn's run fails, which its recover handler is told
   *     dispose(taskRoot) returns
   */
  test("a waiter outside the teardown is told once the teardown has finished, before dispose() returns", async () => {
    const seen: string[] = [];
    let taskRoot!: Root;
    let sentinel!: Compute<number>;
    let task!: Task<never>;
    const r = c.root((r) => {
      taskRoot = r.root((rt) => {
        sentinel = rt.compute(() => 1);
        task = rt.task((cx) => cx.suspend(never(), (v) => v));
      });
      r.spawn((cx) => cx.suspend(task, () => { }, () => {
        seen.push("onReject, teardown finished: " + sentinel.is(Status.Disposed));
      }));
      r.spawn((cx) => {
        cx.recover(() => {
          seen.push("recover, teardown finished: " + sentinel.is(Status.Disposed));
          return true;
        });
        cx.suspend(task, () => { });
      });
    });
    c.dispose(taskRoot);
    seen.push("dispose returned");
    await settle();
    expect(seen).toEqual([
      "onReject, teardown finished: true",
      "recover, teardown finished: true",
      "dispose returned",
    ]);
    c.dispose(r);
  });

  /**
   * The first waiter has no onReject and its recover declines, so the
   * root handles its error and it is disposed on the spot, in the middle
   * of the delivery. The waiters after it are still told, and dispose()
   * throws nothing.
   */
  test("one waiter disposed by its failure does not stop the others from being told", async () => {
    const calls: string[] = [];
    let thrown = null;
    let taskRoot!: Root;
    let task!: Task<never>;
    const r = c.root((r) => {
      r.recover(() => true);
      taskRoot = r.root((rt) => {
        task = rt.task((cx) => cx.suspend(never(), (v) => v));
      });
      r.spawn((cx) => {
        cx.recover(() => false);
        cx.suspend(task, () => { });
      });
      r.spawn((cx) => cx.suspend(task, () => { }, () => calls.push("w2")));
      r.spawn((cx) => cx.suspend(task, () => { }, () => calls.push("w3")));
    });
    try {
      c.dispose(taskRoot);
    } catch (err) {
      thrown = err;
    }
    await settle();
    expect(thrown).toBe(null);
    expect(calls.sort()).toEqual(["w2", "w3"]);
    c.dispose(r);
  });

  test("rows that each own a task and a spawn waiting on it, re-rendered in flight: both aborted, nothing told", async () => {
    const items = c.signal([1, 2]);
    const log: string[] = [];
    c.root((r) => {
      r.recover((e) => log.push("root caught " + e.error));
      r.effect((cx) => {
        for (const it of cx.get(items)) {
          cx.effect((cx2) => {
            const t = cx2.task((cx3) => {
              cx3.controller().signal.addEventListener("abort", () => log.push("task abort " + it));
              return cx3.suspend(new Promise(() => {}), (v) => v);
            });
            cx2.spawn((cx3) => {
              cx3.recover((e) => log.push("spawn caught " + e.error));
              cx3.controller().signal.addEventListener("abort", () => log.push("spawn abort " + it));
              cx3.suspend(t, () => { });
            });
          });
        }
      });
    });
    c.set(items, [3]);
    await settle();
    expect(log).toEqual(["spawn abort 2", "task abort 2", "spawn abort 1", "task abort 1"]);
  });

  test("a task disposed on its own while a sibling spawn waits on it: the spawn's handler gets the PANIC after the task's cleanup", async () => {
    const log: string[] = [];
    let t!: Task<unknown>;
    c.root((r) => {
      t = r.task((cx) => {
        cx.cleanup(() => log.push("task cleanup"));
        return cx.suspend(new Promise(() => {}), (v) => v);
      });
      r.spawn((cx) => {
        cx.recover((e) => log.push("spawn " + e.type + " " + (e.error as Error).message));
        cx.suspend(t, () => {
          log.push("never");
        });
      });
    });
    c.dispose(t);
    await settle();
    expect(log).toEqual(["task cleanup", "spawn " + Defect.Panic + " Awaited task was disposed"]);
  });

  test("a task waiting on a task of another root: disposing the waiter, then the awaited, throws nowhere", async () => {
    let release!: (value: number) => void;
    let B!: Task<number>;
    const rB = c.root((r) => {
      B = r.task((cx) => cx.suspend(new Promise<number>((res) => (release = res)), (v) => v));
    });
    const rA = c.root((r) => {
      r.task((cx) => cx.suspend(B, (v) => v));
    });
    c.dispose(rA);
    expect(() => c.dispose(rB)).not.toThrow();
    release(1);
    await settle();
  });

  test("an onResolve callback that disposes its own spawn: the callback finishes, then one teardown", async () => {
    let release!: (value: number) => void;
    const log: string[] = [];
    let sp!: Spawn;
    const t = c.signal(0);
    c.root((r) => {
      const task = r.task((cx) => cx.suspend(new Promise<number>((res) => (release = res)), (v) => v));
      sp = r.spawn((cx) => {
        cx.get(t);
        cx.cleanup(() => log.push("clean"));
        cx.suspend(task, (v) => {
          log.push("got" + v);
          cx.dispose(sp);
          log.push("after");
        });
      });
    });
    release(1);
    await settle();
    expect(log).toEqual(["got1", "after", "clean"]);
    c.set(t, 1);
    expect(log.length).toBe(3);
  });
});

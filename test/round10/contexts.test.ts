import { describe, describeSrc, test, expect, deferred } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import type { Compute, ComputeReader, Root, RootContext, Spawn, SpawnReader, Step, Task, TaskContext, TaskReader } from "#anod";
import type { SenderFields } from "#anod-internal";
import type { Deferred } from "#test-runner";

/**
 * Round 10, activation contexts and the 4b7dc44 refactor: nodeOf/liveOf
 * forwarding, ended and disposed contexts, inStep, the array await
 * without awaitAll, responders (in _res1 and _responds again since
 * feat/soft-shield), onSettle, and
 * c.touch(x, fn).
 */

const ENDED = "Cannot use the context of a run that has ended";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) {
    await Promise.resolve();
  }
};
function outcome(fn: () => unknown) {
  try {
    return ["ok", fn()];
  } catch (e) {
    return ["throw", e && (e as Error).message !== void 0 ? (e as Error).message : e];
  }
}
const responds = (n: Pick<SenderFields, "_fib">) => n._fib === null ? 0 : (n._fib._res1 !== null ? 1 : 0) + (n._fib._responds !== null ? n._fib._responds.length : 0);
const waiters = (n: Pick<SenderFields, "_fib">) => (n._fib === null ? 0 : (n._fib._wait1 !== null ? 1 : 0) + (n._fib._waiters === null ? 0 : n._fib._waiters.length));

describe("hooks registered during a re-run's teardown", () => {
  /** VERDICT: BUG. A cleanup that registers another cleanup through the
   *  same task context, while the task re-runs, does not run it: the new
   *  hook lands on the node and runs at the teardown of the NEXT
   *  activation (log: cleanup1, run2, --, cleanup2, inner1, run3). The
   *  context of run 1 acts on run 2. Why wrong: addHook()'s comment says
   *  "one added after them, in a hook of the teardown or in dead code
   *  after a plain await, runs at once", and the guide (async.md) says an
   *  ended run's c.cleanup(fn) runs fn at once "so a socket the stale code
   *  opened is closed, not leaked". On disposal it does run at once
   *  (FLAG_DISPOSED is set); on a re-run the node is neither disposed nor
   *  its context ended yet (endContext runs after clearHooks, on purpose,
   *  so cleanups can still write). Root cause: addHook() checks
   *  `node === null || FLAG_DISPOSED` but not FLAG_CLEANING, which
   *  clearHooks() sets for the teardown; adding FLAG_CLEANING to that mask
   *  fixes it (a child's cleanup registering on its parent would then run
   *  at once instead of later in the same teardown; abort listeners too).
   *  Hot path? no.
   *  SKEPTIC: CONFIRMED, but the proposed fix is wrong — the bug holds for a task/spawn context, which belongs to one activation (async.md: old code "can't reach the node's new run"). Adding FLAG_CLEANING to addHook's mask breaks two existing pins for SYNC nodes (cleanup-order.test.js "...on a re-run it waits for the next teardown", finalize.test.js "a finalizer a cleanup registers during a re-run belongs to the next run"). A narrower fix works: in TaskContextProto/SpawnContextProto.cleanup and .finalize, pass null to addHook when `this._node._flag & FLAG_CLEANING`. That passes this test and the generators one with no regressions (tried on a copy).
   *  PORTED to callbacks (2026-11-28). */
  test("a cleanup registered by a task's cleanup during its re-run runs at once, not at the next teardown", async () => {
    const s = c.signal(1);
    const log = [];
    const r = c.root((r) => {
      const t = r.task(s, (v, c) => {
        log.push("run" + v);
        c.cleanup(() => {
          log.push("cleanup" + v);
          c.cleanup(() => log.push("inner" + v));
        });
        return Promise.resolve(v);
      });
      r.effect((c) => { c.get(t); });
    });
    await tick();
    c.set(s, 2);
    await tick();
    log.push("--");
    c.set(s, 3);
    await tick();
    expect(log).toEqual(["run1", "cleanup1", "inner1", "run2", "--", "cleanup2", "inner2", "run3"]);
    c.dispose(r);
  });

  /** VERDICT: BUG (same root cause, addHook without FLAG_CLEANING). An
   *  effect's cleanup that calls c.finalize() during a re-run: the
   *  finalizer runs at the end of the NEXT run (log: cleanup1, run2,
   *  fin1), so it is paired with a run it has nothing to do with. Same for
   *  c.cleanup() there. Why wrong: addHook()'s comment, as above. Hot
   *  path? no.
   *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — an existing passing pin, finalize.test.js "a finalizer a cleanup registers during a re-run belongs to the next run", asserts the opposite for this exact shape. A sync effect's c is the node, which never ends on a re-run, and addHook()'s comment covers only "Disposed, or a context that ended". Changing it means reversing that pin and the one in cleanup-order.test.js. */
  test("a finalizer registered by an effect's cleanup during its re-run runs at once", () => {
    const s = c.signal(1);
    const log: string[] = [];
    c.effect(s, (v, c) => {
      log.push("run" + v);
      c.cleanup(() => {
        log.push("cleanup" + v);
        c.finalize(() => log.push("fin" + v));
      });
    });
    c.set(s, 2);
    expect(log).toEqual(["run1", "cleanup1", "fin1", "run2"]);
  });
});

describe("version() in a teardown", () => {
  /** FIXED (D12, 2026-11-28): _update() stamps _time and _run once the
   *  teardown is done (stamp()), and a task's or a spawn's context keeps
   *  its activation's time. Originally:
   *  VERDICT: UNCLEAR. In the teardown of a re-run, the old activation's
   *  task context is still live (by design: cleanups may write through
   *  it), but c.version() already gives the NEW run's number (seen: run0
   *  v=2, its cleanup v=6, run1 v=6). On disposal the same cleanup gets
   *  -1. Why it may be wrong: async.md says to use c.version() "to tag a
   *  request, a log line or a cache key with the run that made it"; a
   *  cleanup that releases what its run tagged gets the next run's tag. A
   *  TaskContext belongs to one activation, so its version could be that
   *  activation's (or -1, as for an ended one). Root cause: version()
   *  reads node._time, which _update() sets before cleanupRun(). Options:
   *  keep the activation's time on the context; or document that the
   *  version in a cleanup is the next run's. Hot path? no.
   *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — it reproduces, and it clashes with c.current() being true in the same cleanup, but nothing documented is broken: async.md only says version() is "for the current run", and the bail-out pattern (`c.version() !== version`) reads it right. A sync effect's cleanup gets the new time too.
   *  PORTED to callbacks (2026-11-28). */
  test("a task's cleanup during a re-run sees its own run's version", async () => {
    const s = c.signal(0);
    const runs: number[] = [];
    const cleanups: number[] = [];
    const r = c.root((r) => {
      const t = r.task(s, (v, c) => {
        runs.push(c.version());
        c.cleanup(() => cleanups.push(c.version()));
        return Promise.resolve(v);
      });
      r.effect((c) => { c.get(t); });
    });
    await tick();
    c.set(s, 1);
    await tick();
    expect(cleanups[0]).toBe(runs[0]);
    c.dispose(r);
  });

  test("a sync effect's and a sync compute's cleanups see their own run's version", () => {
    const s = c.signal(0);
    const log: string[] = [];
    const r = c.root((r) => {
      r.effect((c) => {
        const v = c.get(s) + ":" + c.version();
        c.cleanup(() => log.push("effect " + v + " " + c.version()));
      });
      const n = r.compute((c) => {
        const v = c.get(s) + ":" + c.version();
        c.controller();
        c.cleanup(() => log.push("compute " + v + " " + c.version()));
        return v;
      });
      r.effect((c) => { c.get(n); });
    });
    c.set(s, 1);
    expect(log.length).toBe(2);
    for (const line of log) {
      const [, v, seen] = line.split(" ");
      expect(seen).toBe(v.split(":")[1]);
    }
    c.dispose(r);
  });

  test("a spawn's cleanup sees its run's version on disposal, and an ended context -1", async () => {
    const s = c.signal(0);
    const log: boolean[] = [];
    let kept!: SpawnReader;
    const r = c.root((r) => {
      r.spawn((c) => {
        c.get(s);
        // oxlint-disable-next-line anod/no-context-escape -- what an ended context does
        kept = c;
        const v = c.version();
        c.cleanup(() => log.push(c.version() === v));
      });
    });
    c.dispose(r);
    expect(log).toEqual([true]);
    expect(kept.version()).toBe(-1);
  });

  test("a task's returned promise's callback, after a write took the place of its load, gets -1", async () => {
    let resolve!: (value?: unknown) => void;
    const versions: number[] = [];
    const t = c.task((c) => {
      versions.push(c.version());
      return new Promise((r) => { resolve = r; }).then(() => {
        versions.push(c.version());
        return 1;
      });
    });
    c.set(t, 5);
    resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(versions[0]).toBeGreaterThan(0);
    expect(versions[1]).toBe(-1);
    expect(c.peek(t)).toBe(5);
    c.dispose(t);
  });
});

describe("adopting thenables", () => {
  /** VERDICT: BUG (low: non-native thenables only). In the setup form,
   *  resolve(x) where x.then throws: the error is thrown into the code
   *  that called resolve, and the task stays loading for good. Why wrong:
   *  async.md: "`resolve(promise)` adopts the promise, as a promise's own
   *  `resolve` does: the node settles with what it gives, or fails if it
   *  rejects"; a native resolve(x) with a throwing then rejects. Root
   *  cause: resolvePromise()'s settle() sets done = true, then calls
   *  onSettle(val, adopted), i.e. val.then(...) synchronously, unguarded.
   *  Passing Promise.resolve(val) to onSettle fixes this and the nested
   *  thenable case below. Hot path? no.
   *  SKEPTIC: CONFIRMED (low) — settle() sets done = true and then calls val.then() unguarded, so the throw escapes into the caller and nothing settles the task. `onSettle(Promise.resolve(val), adopted)` fixes it with no regressions. A native promise passes through Promise.resolve unchanged, so it gains no extra microtask. */
  test("resolve() of a thenable whose then throws fails the task", async () => {
    const bad = { then() { throw new Error("bad then"); } };
    let t!: Task<unknown>;
    let thrown = null;
    const r = c.root((r) => {
      r.recover(() => {});
      t = r.task((c) => c.suspend((resolve) => {
        try {
          resolve(bad);
        } catch (e) {
          thrown = e.message;
        }
      }));
    });
    await tick();
    expect(thrown).toBe(null);
    expect(t.is(Status.Loading)).toBe(false);
    expect(t.is(Status.Error)).toBe(true);
    c.dispose(r);
  });

  /** VERDICT: UNCLEAR (low: Promises/A+ thenables never fulfil with a
   *  thenable). A sync task fn that returns a thenable fulfilling with
   *  another thenable settles with the inner thenable as its value; the
   *  same thenable returned from an async fn, awaited, or passed to
   *  c.suspend(x, onResolve) gives 7. The guide says a returned promise
   *  "is adopted". Root cause: startAsync() -> resolvePromise(), whose
   *  non-setup path is onSettle(source, settle) with no recursive
   *  adoption (the setup form adopts one level). Hot path? no.
   *  SKEPTIC: CONFIRMED (low, stays UNCLEAR on priority) — it reproduces and the cause is right, but only a non-A+ thenable ever fulfils with a thenable. `onSettle(Promise.resolve(source), settle)` in resolvePromise() passes this with no regressions in the full suite.
   *  PORTED to callbacks (2026-11-28). */
  test("a thenable returned by a task fn is adopted all the way, as c.suspend(x, onResolve) adopts it", async () => {
    const inner = { then(f: (v: number) => void) { f(7); } };
    /** Not A+: it fulfils with a thenable, which must be adopted too. */
    const outer = { then(f: (v: unknown) => void) { f(inner); } } as PromiseLike<number>;
    let sync!: Task<number>, viaSuspend!: Task<number>;
    const r = c.root((r) => {
      sync = r.task(() => outer);
      viaSuspend = r.task((c) => c.suspend(outer, (v) => v));
    });
    await tick();
    expect(c.peek(viaSuspend)).toBe(7);
    expect(c.peek(sync)).toBe(7);
    c.dispose(r);
  });
});

describe("pinned (passing)", () => {
  test("an ended task context: these throw ENDED, the rest answer as async.md lists", async () => {
    const s = c.signal(1);
    const other = c.signal(5);
    let ctx!: TaskContext;
    const r = c.root((r) => {
      const t = r.task(s, (v, c) => {
        // oxlint-disable-next-line anod/no-context-escape -- what an ended context does
        if (v === 1) ctx = c;
        c.suspend(new Promise(() => {}), () => {});
      });
      r.effect((c) => { c.get(t); });
    });
    c.set(s, 2);
    await tick();
    const ended: Record<string, () => unknown> = {
      // @ts-expect-error: a bound task's context has no get(); this pins that an ended one throws ENDED all the same
      // oxlint-disable-next-line anod/no-unavailable-context-method -- what an ended context does
      get: () => ctx.get(other),
      set: () => ctx.set(other, 9),
      touch: () => ctx.touch(other, () => {}),
      batch: () => ctx.batch(() => 1),
      guard: () => ctx.guard(() => {}),
      shield: () => ctx.shield(),
      error: () => ctx.error(other),
      loading: () => ctx.loading(),
      is: () => ctx.is(Status.Loading),
      refresh: () => ctx.refresh(),
      equal: () => ctx.equal(false),
      refuse: () => ctx.refuse(1),
    };
    for (const k in ended) {
      expect([k, outcome(ended[k])]).toEqual([k, ["throw", ENDED]]);
    }
    expect(c.peek(other)).toBe(5);
    expect(ctx.current()).toBe(false);
    expect(ctx.version()).toBe(-1);
    expect(ctx.controller().signal.aborted).toBe(true);
    expect(ctx.peek(other)).toBe(5);
    let ran = 0;
    ctx.cleanup(() => ran++);
    ctx.finalize(() => ran++);
    expect(ran).toBe(2);
    let resumed = false;
    ctx.suspend(Promise.resolve(1), () => { resumed = true; });
    await tick();
    expect(resumed).toBe(false);
    c.dispose(r);
  });

  test("an ended spawn context throws ENDED for its owner methods too", async () => {
    const s = c.signal(1);
    let ctx!: SpawnReader;
    const r = c.root((r) => {
      r.spawn((c) => {
        // oxlint-disable-next-line anod/no-context-escape -- what an ended context does
        if (c.get(s) === 1) ctx = c;
        c.suspend(new Promise(() => {}), () => {});
      });
    });
    c.set(s, 2);
    await tick();
    const ch = c.channel(0);
    const ended: Record<string, () => unknown> = {
      post: () => ctx.post(ch, () => {}),
      fatal: () => ctx.fatal(1),
      shield: () => ctx.shield(true),
      recover: () => ctx.recover(() => {}),
      compute: () => ctx.compute(() => 1),
      task: () => ctx.task(() => 1),
      effect: () => ctx.effect(() => {}),
      spawn: () => ctx.spawn(() => {}),
      on: () => ctx.subscribe(s, () => {}),
    };
    for (const k in ended) {
      expect([k, outcome(ended[k])]).toEqual([k, ["throw", ENDED]]);
    }
    expect(ch.is(Status.Loading)).toBe(false);
    c.dispose(r);
  });

  test("a write that takes the place of a load ends the context after its cleanups ran with it", async () => {
    const d = deferred();
    const log: string[] = [];
    let ctx!: TaskReader, t!: Task<unknown>;
    const r = c.root((r) => {
      t = r.task((c) => {
        // oxlint-disable-next-line anod/no-context-escape -- what an ended context does
        ctx = c;
        c.cleanup(() => log.push("cleanup current=" + c.current()));
        return c.suspend(d.promise, (v) => {
          log.push("resumed");
          return v;
        });
      });
    });
    c.set(t, 9);
    expect(ctx.current()).toBe(false);
    expect(outcome(() => ctx.set(c.signal(0), 1))).toEqual(["throw", ENDED]);
    d.resolve(1);
    await tick();
    expect(log).toEqual(["cleanup current=true"]);
    expect(c.peek(t)).toBe(9);
    c.dispose(r);
  });

  test("a disposed compute's c writes inside another node's run, and throws ENDED from outside", () => {
    const s = c.signal(0);
    const t = c.signal(0);
    let cc!: ComputeReader;
    // oxlint-disable-next-line anod/no-context-escape -- what a disposed compute's context does
    const comp = c.compute((c) => { cc = c; return c.get(s); });
    c.dispose(comp);
    const inside: unknown[] = [];
    c.effect((c) => {
      c.get(s);
      // oxlint-disable-next-line anod/no-outer-context -- what a disposed compute's context does
      inside.push(outcome(() => cc.set(t, 1)));
      // oxlint-disable-next-line anod/no-outer-context -- what a disposed compute's context does
      inside.push(outcome(() => cc.batch(() => 2)));
    });
    expect(inside).toEqual([["ok", void 0], ["ok", 2]]);
    expect(c.peek(t)).toBe(1);
    expect(outcome(() => cc.set(t, 2))).toEqual(["throw", ENDED]);
    expect(outcome(() => cc.touch(t))).toEqual(["throw", ENDED]);
  });

  test("a root disposed from its own cleanup: the cleanup still writes, the root's c has ended after", () => {
    const s = c.signal(0);
    let rc!: RootContext;
    const r = c.root((r) => {
      // oxlint-disable-next-line anod/no-context-escape -- what a disposed root's context does
      rc = r;
      r.cleanup(() => {
        r.dispose(r);
        r.set(s, 1);
      });
    });
    c.dispose(r);
    expect(c.peek(s)).toBe(1);
    expect(outcome(() => rc.batch(() => 1))).toEqual(["throw", ENDED]);
  });

  test("a cleanup registered by a cleanup during disposal runs at once (effect, spawn, root)", async () => {
    const log = [];
    const e = c.effect((c) => { c.cleanup(() => { log.push("e"); c.cleanup(() => log.push("e-inner")); }); });
    const r = c.root((r) => {
      r.cleanup(() => { log.push("r"); r.cleanup(() => log.push("r-inner")); });
      r.spawn((c) => { c.cleanup(() => { log.push("s"); c.cleanup(() => log.push("s-inner")); }); });
    });
    await tick();
    c.dispose(e);
    c.dispose(r);
    log.push("after");
    expect(log).toEqual(["e", "e-inner", "s", "s-inner", "r", "r-inner", "after"]);
  });

  test("c.batch() in a step that throws: the writes it made before land with the step", async () => {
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

  test("c.touch(x, fn) in a step lands with the step's other writes", async () => {
    const a = c.signal({ n: 0 });
    const b = c.signal(0);
    const seen: number[][] = [];
    const r = c.root((r) => {
      r.effect((c) => { seen.push([c.get(a).n, c.get(b)]); });
      r.spawn((c) => {
        c.suspend(Promise.resolve(), () => {
          c.touch(a, (v) => { v.n = 1; });
          c.set(b, 1);
        });
      });
    });
    await tick();
    expect(seen).toEqual([[0, 0], [1, 1]]);
    c.dispose(r);
  });

  test("c.touch(x, fn): fn gets a queued write's value; a disposed x throws; fn may dispose x", () => {
    const s = c.signal({ n: 0 });
    const seen: number[] = [];
    c.effect((c) => { seen.push(c.get(s).n); });
    const next = { n: 5 };
    let got;
    c.batch((c) => {
      c.set(s, next);
      c.touch(s, (v) => { got = v; v.n = 6; });
    });
    expect(got).toBe(next);
    expect(seen).toEqual([0, 6]);

    let comp!: Compute<{ n: number; }>;
    const r = c.root((r) => { comp = r.compute(() => ({ n: 1 })); });
    expect(outcome(() => c.touch(comp, () => c.dispose(r)))).toEqual(["ok", void 0]);
    expect(outcome(() => c.touch(comp))[0]).toBe("throw");
  });

  describe("array waits without awaitAll", () => {
    test("[] and plain values resolve to a copy", async () => {
      const input = [1, "a", null];
      const got: ([] | (string | number | null)[])[] = [];
      const r = c.root((r) => {
        r.spawn((c) => {
          c.suspend([], (a) => {
            got.push(a);
            c.suspend(input, (b) => {
              got.push(b);
            });
          });
        });
      });
      await tick();
      expect(got).toEqual([[], [1, "a", null]]);
      expect(got[1]).not.toBe(input);
      c.dispose(r);
    });

    test("the same promise twice; the first rejection wins; a throwing then rejects", async () => {
      const d = deferred(), d1 = deferred(), d2 = deferred();
      const bad = { then() { throw new Error("bad then"); } };
      const got: unknown[] = [];
      const r = c.root((r) => {
        r.spawn((c) => {
          c.suspend([d.promise, d.promise], (v) => {
            got.push(v);
            c.suspend([d1.promise, d2.promise], () => { }, (e) => {
              got.push(e.error);
              c.suspend([bad, 1], () => { }, (e) => { got.push(e instanceof Defect && (e.error as Error).message); });
            });
          });
        });
      });
      d.resolve(3);
      await settle();
      d2.reject("two");
      await settle();
      d1.reject("one");
      await tick();
      expect(got).toEqual([[3, 3], "two", "bad then"]);
      c.dispose(r);
    });

    test("a re-run drops the old array's late result", async () => {
      const s = c.signal(1);
      const ds: Deferred<unknown>[] = [];
      const after: [unknown, number][] = [];
      const r = c.root((r) => {
        r.spawn((c) => {
          const v = c.get(s);
          const d = deferred();
          ds.push(d);
          c.suspend([d.promise, v], (x) => {
            after.push(x);
          });
        });
      });
      c.set(s, 2);
      ds[0].resolve("old");
      ds[1].resolve("new");
      await tick();
      expect(after).toEqual([["new", 2]]);
      c.dispose(r);
    });

    test("the callback form over promises resolves and rejects through its callbacks", async () => {
      const d1 = deferred<number>(), d2 = deferred<number>(), d3 = deferred();
      let sum!: Task<number>, caught!: Task<string>;
      const r = c.root((r) => {
        sum = r.task((c) => c.suspend([d1.promise, d2.promise], ([a, b]) => a + b));
        caught = r.task((c) => c.suspend([d3.promise, 1], () => "no", (e) => "caught:" + e.error));
      });
      d1.resolve(1);
      d2.resolve(2);
      d3.reject("x");
      await tick();
      expect([c.peek(sum), c.peek(caught)]).toEqual([3, "caught:x"]);
      c.dispose(r);
    });

    test("tasks, promises and values mixed, in a callback step", async () => {
      const dt = deferred(), dp = deferred();
      const got: [unknown, unknown, number][] = [];
      const r = c.root((r) => {
        const t = r.task((c) => c.suspend(dt.promise, (x) => x));
        r.spawn((c) => { c.suspend([t, dp.promise, 7], (v) => { got.push(v); }); });
      });
      dp.resolve("p");
      await tick();
      expect(got).toEqual([]);
      dt.resolve("t");
      await tick();
      expect(got).toEqual([["t", "p", 7]]);
      c.dispose(r);
    });
  });

  /** They read engine fields, which the dist build renames. */
  describeSrc("responders in _res1 and _responds", () => {
    test("one wait at a time keeps its responder in _res1, and allocates no array", async () => {
      const d1 = deferred(), d2 = deferred();
      let t1!: Task<unknown>, t2!: Task<unknown>, sp!: Spawn;
      const r = c.root((r) => {
        t1 = r.task((c) => c.suspend(d1.promise, (x) => x));
        t2 = r.task((c) => c.suspend(d2.promise, (x) => x));
        sp = r.spawn((c) => {
          c.suspend(t1, () => {
            c.suspend(t2, () => { });
          });
        });
      });
      expect([sp._fib!._res1 === t1, sp._fib!._responds]).toEqual([true, null]);
      d1.resolve(1);
      await tick();
      expect([sp._fib!._res1 === t2, sp._fib!._responds]).toEqual([true, null]);
      d2.resolve(2);
      await tick();
      expect([sp._fib!._res1, sp._fib!._responds]).toEqual([null, null]);
      c.dispose(r);
    });

    test("[t, t] waits once per slot and leaves no waiter or responder behind", async () => {
      const d = deferred<number>();
      let t!: Task<number>, sp!: Spawn, got;
      const r = c.root((r) => {
        t = r.task((c) => c.suspend(d.promise, (x) => x));
        sp = r.spawn((c) => { c.suspend([t, t], (v) => { got = v; }); });
      });
      d.resolve(3);
      await tick();
      expect([got, responds(sp), waiters(t)]).toEqual([[3, 3], 0, 0]);
      c.dispose(r);
    });

    test("one of two waited tasks disposed: onReject gets the panic, and the other is left", async () => {
      const d1 = deferred(), d2 = deferred();
      let t1!: Task<unknown>, t2!: Task<unknown>, sp!: Spawn, got: unknown, inner!: Root;
      const r = c.root((r) => {
        t2 = r.task((c) => c.suspend(d2.promise, (x) => x));
        inner = r.root((r2) => { t1 = r2.task((c) => c.suspend(d1.promise, (x) => x)); });
        sp = r.spawn((c) => {
          c.suspend([t1, t2], () => { }, (e) => { got = e; });
        });
      });
      c.dispose(inner);
      await tick();
      expect(got instanceof Defect && got.type).toBe(Defect.Panic);
      expect((got as Defect<Error>).error.message).toBe("Awaited task was disposed");
      expect([responds(sp), waiters(t2)]).toEqual([0, 0]);
      c.dispose(r);
    });

    test("many waits in one activation, single and array, leave no responders", async () => {
      const ds: Deferred<unknown>[] = [];
      const tasks: Task<unknown>[] = [];
      let sp!: Spawn;
      let done = false;
      function steps(c: SpawnReader, i: number): Step<void> {
        if (i === tasks.length) {
          return c.suspend(tasks, () => { done = true; });
        }
        return c.suspend(tasks[i], () => steps(c, i + 1));
      }
      const r = c.root((r) => {
        for (let i = 0; i < 4; i++) {
          const d = deferred();
          ds.push(d);
          tasks.push(r.task((c) => c.suspend(d.promise, (x) => x)));
        }
        sp = r.spawn((c) => {
          steps(c, 0);
        });
      });
      for (const d of ds) {
        d.resolve(1);
        await settle();
      }
      await tick();
      expect(done).toBe(true);
      expect(responds(sp)).toBe(0);
      for (const t of tasks) expect(waiters(t)).toBe(0);
      c.dispose(r);
    });

    test("an awaiter re-run before the task settles: its old callback never runs, nothing is left", async () => {
      const d = deferred();
      const s = c.signal(0);
      const log: string[] = [];
      let t!: Task<unknown>, w!: Task<unknown>;
      const r = c.root((r) => {
        t = r.task((c) => c.suspend(d.promise, (x) => x));
        w = r.task((c) => {
          const v = c.get(s);
          return c.suspend(t, (x) => { log.push("cb" + v); return x; });
        });
        r.effect((c) => { c.get(w); });
      });
      c.set(s, 1);
      expect([responds(w), waiters(t)]).toEqual([1, 1]);
      d.resolve(1);
      await tick();
      expect([log, responds(w), waiters(t)]).toEqual([["cb1"], 0, 0]);
      c.dispose(r);
    });
  });

  test("the setup form's resolve(promise) adopts it, a rejection too", async () => {
    const ok = deferred(), bad = deferred();
    let a!: Task<unknown>, b!: Task<unknown>;
    const r = c.root((r) => {
      r.recover(() => {});
      a = r.task((c) => c.suspend((res) => { res(ok.promise); }));
      b = r.task((c) => c.suspend((res) => { res(bad.promise); }));
    });
    ok.resolve(4);
    bad.reject("no");
    await tick();
    expect(c.peek(a)).toBe(4);
    expect(b.is(Status.Error)).toBe(true);
    expect((c.peek(b) as Defect).error).toBe("no");
    c.dispose(r);
  });
});

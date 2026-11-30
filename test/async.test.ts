import { describe, test, expect, msg, deferred } from "#test-runner";
import type { Deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";
import type { RootContext, Spawn, Task, TaskReader } from "#anod";

const tick = () => Promise.resolve();
/** Three microtasks: enough for a returned promise or a step to settle. */
const settle = () => tick().then(tick).then(tick);
/** Runs n microtasks: enough for a chain of steps to settle. */
const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};


/** A task in root r that waits on a promise the test settles. */
function gate<T = unknown>(r: RootContext, opts?: number) {
  const d = deferred<T>();
  const task = r.task(() => d.promise, void 0, opts);
  return { task, resolve: d.resolve, reject: d.reject };
}

/** A fake fetch: each call is a deferred, kept in calls, aborted with its signal. */
interface ApiCall { arg: unknown; signal: AbortSignal | undefined; resolve(value?: unknown): void; reject(error: unknown): void; aborted: boolean }

function fakeApi() {
  const calls: ApiCall[] = [];
  const api = function (arg: unknown, signal?: AbortSignal) {
    const d = deferred();
    const call: ApiCall = { arg, signal, resolve: d.resolve, reject: d.reject, aborted: false };
    if (signal) {
      signal.addEventListener("abort", () => {
        call.aborted = true;
      });
    }
    calls.push(call);
    return d.promise;
  };
  api.calls = calls;
  api.last = () => calls[calls.length - 1];
  return api;
}


describe("async", () => {
  describe("promise", () => {
    test("is loading while the promise is pending", async () => {
      let resolve!: (value?: unknown) => void;
      const c1 = c.task((c) => {
        return new Promise((r) => {
          resolve = r;
        });
      });

      expect(c1.is(Status.Loading)).toBe(true);

      resolve(42);
      await settle();

      expect(c1.is(Status.Loading)).toBe(false);
    });

    test("returns seed value while loading", async () => {
      let resolve!: (value: number) => void;
      const c1 = c.task((c) => {
        return new Promise<number>((r) => {
          resolve = r;
        });
      }, 0);

      expect(c.peek(c1)).toBe(0);
      expect(c1.is(Status.Loading)).toBe(true);

      resolve(99);
      await settle();

      expect(c.peek(c1)).toBe(99);
      expect(c1.is(Status.Loading)).toBe(false);
    });

    test("settles to the resolved value", async () => {
      const c1 = c.task((c) => {
        return Promise.resolve(42);
      });

      expect(c1.is(Status.Loading)).toBe(true);
      await settle();

      expect(c.peek(c1)).toBe(42);
      expect(c1.is(Status.Loading)).toBe(false);
      expect(c1.is(Status.Error)).toBe(false);
    });

    test("sets error flag on rejection", async () => {
      const c1 = c.task((c) => {
        return Promise.reject(new Error("async error"));
      });

      await settle();

      expect(c1.is(Status.Error)).toBe(true);
      expect(c1.is(Status.Loading)).toBe(false);
    });

    test("get() returns error POJO after rejection", async () => {
      const c1 = c.task((c) => {
        return Promise.reject(new Error("async error"));
      });

      await settle();

      expect(c1.is(Status.Error)).toBe(true);
      expect(c.peek(c1).type).toBe(2);
      expect((c.peek(c1).error as Error).message).toBe("async error");
    });

    test("clears error on subsequent successful resolution", async () => {
      const s1 = c.signal(true);
      const c1 = c.task((c) => {
        return c.get(s1)
          ? Promise.reject(new Error("fail"))
          : Promise.resolve(42);
      });

      await settle();
      expect(c1.is(Status.Error)).toBe(true);

      c.set(s1, false);
      c.peek(c1); // Pull to trigger re-evaluation
      await settle();

      expect(c1.is(Status.Error)).toBe(false);
      expect(c.peek(c1)).toBe(42);
    });

    test("notifies downstream effect when promise settles", async () => {
      const c1 = c.task((c) => {
        return Promise.resolve(42);
      });
      let received: unknown = void 0;

      c.effect((c) => {
        received = c.get(c1);
      });

      expect(received).toBeUndefined(); // seed while loading
      await settle();

      expect(received).toBe(42);
    });

    test("ignores stale promise when signal updates before it resolves", async () => {
      const resolvers: ((value: unknown) => void)[] = [];
      const s1 = c.signal(0);

      const c1 = c.task((c) => {
        const v = c.get(s1);
        return new Promise((r) => {
          resolvers[v] = r;
        });
      });

      // Trigger a second promise by updating the signal
      c.set(s1, 1);
      c.peek(c1); // Pull to trigger re-evaluation with new signal value

      // Resolve the stale (first) promise — should be ignored
      resolvers[0](100);
      await settle();

      expect(c1.is(Status.Loading)).toBe(true); // still loading; second promise not yet resolved

      // Resolve the current (second) promise
      resolvers[1](200);
      await settle();

      expect(c.peek(c1)).toBe(200);
      expect(c1.is(Status.Loading)).toBe(false);
    });
  });

  describe("context", () => {
    test("reads a signal before a suspend and in its step", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      const c1 = c.task((c) => {
        let a = c.get(s1);
        c.suspend(tick(), () => {
          let b = c.get(s2);
          return a + b;
        });
      });
      await settle();
      expect(c.peek(c1)).toBe(11);
    });

    test("re-runs when a dep added in a step changes", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      let runs = 0;
      const c1 = c.task((c) => {
        runs++;
        c.get(s1);
        c.suspend(tick(), () => c.get(s2));
      });
      await settle();
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(1);

      c.set(s2, 20);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(20);
      expect(runs).toBe(2);
    });

    test("tear-down: stale dep is not re-subscribed if not re-read", async () => {
      const s1 = c.signal(true);
      const sA = c.signal("a");
      const sB = c.signal("b");
      let runs = 0;
      const c1 = c.task((c) => {
        runs++;
        let sel = c.get(s1);
        c.suspend(tick(), () => (sel ? c.get(sA) : c.get(sB)));
      });
      await settle();
      expect(c.peek(c1)).toBe("a");

      // sB is not a current dep — changing it must NOT trigger a re-run.
      c.set(sB, "B");
      await tick();
      expect(runs).toBe(1);

      // Flip: now sB becomes the dep, sA is torn down.
      c.set(s1, false);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe("B");
      expect(runs).toBe(2);

      // sA no longer a dep.
      c.set(sA, "AA");
      await tick();
      expect(runs).toBe(2);
    });

    test("duplicate reads in same sync chunk are cleaned by checkDeps", async () => {
      const s1 = c.signal(5);
      let runs = 0;
      const c1 = c.task((c) => {
        runs++;
        let sum = 0;
        for (let i = 0; i < 10; i++) {
          sum += c.get(s1);
        }
        c.suspend(tick(), () => sum);
      });
      await settle();
      expect(c.peek(c1)).toBe(50);
      expect(runs).toBe(1);

      c.set(s1, 6);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(60);
      expect(runs).toBe(2);

      c.dispose(c1);
      const c2 = c.compute((c) => c.get(s1) + 1);
      expect(c.peek(c2)).toBe(7);
      c.set(s1, 7);
      expect(c.peek(c2)).toBe(8);
    });

    test("cross-compute pollution: same signal read in the fn and in its step is deduped", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      const c0 = c.compute((c) => c.get(s2) * 100);
      expect(c.peek(c0)).toBe(1000);

      let runs = 0;
      const c1 = c.task((c) => {
        runs++;
        c.get(s1);
        c.get(s2);
        c.suspend(tick(), () => c.get(s2));
      });
      await settle();
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(1);

      c.set(s2, 20);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(20);
      expect(runs).toBe(2);

      c.dispose(c1);
      const c2 = c.compute((c) => c.get(s2));
      expect(c.peek(c2)).toBe(20);
      c.set(s2, 21);
      expect(c.peek(c2)).toBe(21);
    });

    test("a captured context is the activation's, and ends when the task runs again", async () => {
      const s1 = c.signal(1);
      let captured!: TaskReader;
      const c1 = c.task((c) => {
        if (captured === void 0) {
          // oxlint-disable-next-line anod/no-context-escape -- pins when a kept context ends
          captured = c;
        }
        c.suspend(tick(), () => c.get(s1));
      });
      await settle();
      expect(c.peek(c1)).toBe(1);
      /** A task's context is its activation's, not the node. */
      expect(captured).not.toBe(c1);
      expect(captured.current()).toBe(true);
      /** A lazy task runs again on its next read. */
      c.set(s1, 2);
      c.peek(c1);
      expect(captured.current()).toBe(false);
      await settle();
      expect(c.peek(c1)).toBe(2);
    });

    test("task with bound signal dependency", async () => {
      const s1 = c.signal(5);
      const c1 = c.task(s1, (val, c) => {
        return Promise.resolve(val * 2);
      });
      await settle();
      expect(c.peek(c1)).toBe(10);

      c.set(s1, 6);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(12);
    });

    test("spawn with bound signal dependency", async () => {
      const s1 = c.signal(1);
      let observed = null;
      c.spawn(s1, (val, c) => {
        c.suspend(Promise.resolve(val), (v) => {
          observed = v;
        });
      });
      await settle();
      expect(observed).toBe(1);

      c.set(s1, 2);
      await settle();
      expect(observed).toBe(2);
    });

    test("dynamic spawn: reads signals in the fn and in a step", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      let observed = null;
      c.spawn((c) => {
        let a = c.get(s1);
        c.suspend(tick(), () => {
          let b = c.get(s2);
          observed = a + b;
        });
      });
      await settle();
      expect(observed).toBe(11);

      c.set(s2, 20);
      await settle();
      expect(observed).toBe(21);
    });
  });

  describe("STABLE", () => {
    test("a STABLE task tracks the reads of its first run", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      let runs = 0;
      const c1 = c.task((c) => {
        runs++;
        const v1 = c.get(s1);
        const v2 = c.get(s2);
        c.suspend(tick(), () => v1 + v2);
      }, void 0, Mode.Stable);
      await settle();
      expect(c.peek(c1)).toBe(11);

      c.set(s2, 20);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(21);
      expect(runs).toBe(2);
    });

    test("a STABLE task does not track a read that starts on a later run", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      let runs = 0;
      const c1 = c.task((c) => {
        runs++;
        const v1 = c.get(s1);
        const v2 = v1 > 1 ? c.get(s2) : 0;
        c.suspend(tick(), () => v1 + v2);
      }, void 0, Mode.Stable);
      await settle();
      expect(c.peek(c1)).toBe(1);

      c.set(s1, 2);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(12);
      expect(runs).toBe(2);

      c.set(s2, 99);
      c.peek(c1);
      await settle();
      expect(runs).toBe(2);
      expect(c.peek(c1)).toBe(12);
    });

    test("c.equal() is callable on the context and propagates to node", async () => {
      const src = c.signal(0);
      const c1 = c.task((c) => {
        const v = c.get(src);
        c.equal(true);
        c.suspend(tick(), () => v);
      });
      await settle();
      expect(c.peek(c1)).toBe(0);
    });

    test("STABLE on spawn()", async () => {
      const s1 = c.signal(1);
      const s2 = c.signal(100);
      const s3 = c.signal(1000);
      let runs = 0;
      let observed;
      /** The first run collects all deps (s1, s2). From run 2 on, the
       *  deps are frozen: s3 is read but not tracked. */
      c.spawn((c) => {
        runs++;
        const v1 = c.get(s1);
        const v2 = c.get(s2);
        if (v1 > 1) c.get(s3); // only read on run 2+
        c.suspend(tick(), () => {
          observed = v1 + v2;
        });
      }, Mode.Stable);
      await settle();
      expect(observed).toBe(101);
      expect(runs).toBe(1);

      c.set(s2, 200); // tracked from run 1
      await settle();
      expect(observed).toBe(201);
      expect(runs).toBe(2);

      c.set(s3, 9999); // read on run 2 but NOT tracked (stable)
      await settle();
      expect(runs).toBe(2);

      c.set(s1, 2); // tracked from run 1
      await settle();
      expect(observed).toBe(202);
      expect(runs).toBe(3);
    });
  });

  describe("suspend", () => {
    test("resolves value when node is still alive", async () => {
      const c1 = c.task((c) => {
        c.suspend(Promise.resolve(42), (val) => {
          return val;
        });
      });
      await settle();
      expect(c.peek(c1)).toBe(42);
    });

    test("never resumes when node is disposed", async () => {
      let continued = false;
      let resolve!: (value?: unknown) => void;
      const c1 = c.task((c) => {
        c.suspend(
          new Promise((r) => {
            resolve = r;
          }),
          () => {
            continued = true;
            return 99;
          }
        );
      });

      c.dispose(c1);
      resolve(42);
      await settle();

      expect(continued).toBe(false);
    });

    test("never resumes when node re-runs (stale activation)", async () => {
      const s1 = c.signal(1);
      let firstContinued = false;
      let firstResolve!: (value: unknown) => void;
      let runs = 0;

      const c1 = c.task((c) => {
        runs++;
        const v = c.get(s1);
        if (runs === 1) {
          c.suspend(
            new Promise((r) => {
              firstResolve = r;
            }),
            () => {
              firstContinued = true;
              return v;
            }
          );
          return;
        }
        c.suspend(Promise.resolve(v * 10), (w) => w);
      });

      expect(c1.is(Status.Loading)).toBe(true);
      expect(runs).toBe(1);

      c.set(s1, 2);
      c.peek(c1);
      await settle();

      expect(runs).toBe(2);
      expect(c.peek(c1)).toBe(20);

      firstResolve(999);
      await settle();

      expect(firstContinued).toBe(false);
      expect(c.peek(c1)).toBe(20);
    });

    test("suspend propagates rejections when node is current", async () => {
      const c1 = c.task((c) => {
        c.suspend(Promise.reject(new Error("boom")), (v) => v);
      });
      await settle();

      expect(c1.is(Status.Error)).toBe(true);
      expect((c.peek(c1) as Defect).type).toBe(2);
      expect((c.peek(c1) as Defect<Error>).error.message).toBe("boom");
    });

    test("suspend works with bound task", async () => {
      const s1 = c.signal(5);
      const c1 = c.task(s1, (val, c) => {
        c.suspend(Promise.resolve(val + 1), (result) => {
          return result;
        });
      });
      await settle();
      expect(c.peek(c1)).toBe(6);

      c.set(s1, 10);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(11);
    });

    test("suspend works with spawn", async () => {
      let observed = null;
      c.spawn((c) => {
        c.suspend(Promise.resolve(42), (v) => {
          observed = v;
        });
      });
      await settle();
      expect(observed).toBe(42);
    });
  });

  describe("controller", () => {
    test("returns an AbortController", async () => {
      const c1 = c.task((c) => {
        const ctrl = c.controller();
        expect(ctrl).toBeInstanceOf(AbortController);
        expect(ctrl.signal.aborted).toBe(false);
        c.suspend(Promise.resolve(42), (v) => v);
      });
      await settle();
      expect(c.peek(c1)).toBe(42);
    });

    test("controller is aborted on re-run", async () => {
      const s1 = c.signal(1);
      let captured = null as AbortController | null;

      const c1 = c.task((c) => {
        const ctrl = c.controller();
        if (captured === null) {
          captured = ctrl;
        }
        const v = c.get(s1);
        c.suspend(Promise.resolve(v), (w) => w);
      });
      await settle();
      expect(c.peek(c1)).toBe(1);
      expect(captured!.signal.aborted).toBe(false);

      c.set(s1, 2);
      c.peek(c1);
      /** The old controller should be aborted on re-run. */
      expect(captured!.signal.aborted).toBe(true);

      await settle();
      expect(c.peek(c1)).toBe(2);
    });

    test("controller is aborted on dispose", async () => {
      let captured = null;

      const c1 = c.task((c) => {
        captured = c.controller();
        c.suspend(Promise.resolve(1), (v) => v);
      });
      await settle();
      expect(captured!.signal.aborted).toBe(false);

      c.dispose(c1);
      expect(captured!.signal.aborted).toBe(true);
    });

    test("controller works with spawn", async () => {
      const s1 = c.signal(1);
      let captured = null as AbortController | null;

      c.spawn((c) => {
        const ctrl = c.controller();
        if (captured === null) {
          captured = ctrl;
        }
        c.get(s1);
        c.suspend(tick(), () => {});
      });
      await settle();
      expect(captured!.signal.aborted).toBe(false);

      c.set(s1, 2);
      await settle();
      /** A re-run aborts the previous activation's controller even
       *  when that activation has completed, as for a compute (D1). */
      expect(captured!.signal.aborted).toBe(true);
    });

    test("each run gets a fresh controller", async () => {
      const s1 = c.signal(1);
      let controllers: AbortController[] = [];

      const c1 = c.task((c) => {
        controllers.push(c.controller());
        const v = c.get(s1);
        c.suspend(Promise.resolve(v), (w) => w);
      });
      await settle();

      c.set(s1, 2);
      c.peek(c1);
      await settle();

      expect(controllers.length).toBe(2);
      expect(controllers[0]).not.toBe(controllers[1]);
      expect(controllers[0].signal.aborted).toBe(true);
      expect(controllers[1].signal.aborted).toBe(false);
    });
  });

  describe("suspend task", () => {
    test("fast-path: spawn waits on a settled task", async () => {
      const taskA = c.task((c) => Promise.resolve(42));
      await settle();
      expect(c.peek(taskA)).toBe(42);

      let observed = null;
      c.spawn((c) => {
        c.suspend(taskA, (v) => {
          observed = v;
        });
      });
      await settle();
      expect(observed).toBe(42);
    });

    test("slow-path: spawn waits on a loading task", async () => {
      let resolve!: (value?: unknown) => void;
      const taskA = c.task((c) => {
        return new Promise((r) => {
          resolve = r;
        });
      });
      expect(taskA.is(Status.Loading)).toBe(true);

      let observed = null;
      c.spawn((c) => {
        c.suspend(taskA, (v) => {
          observed = v;
        });
      });
      await settle();
      expect(observed).toBe(null);

      resolve(99);
      await settle();
      expect(observed).toBe(99);
    });

    test("waiting spawn re-runs before task settles: waiter removed", async () => {
      let resolve!: (value?: unknown) => void;
      const taskA = c.task((c) => {
        return new Promise((r) => {
          resolve = r;
        });
      });

      const s1 = c.signal(1);
      let observed = null;
      let runs = 0;
      c.spawn((c) => {
        runs++;
        const v = c.get(s1);
        if (runs === 1) {
          c.suspend(taskA, (w) => {
            observed = w;
          });
          return;
        }
        c.suspend(tick(), () => {});
      });
      await settle();
      expect(runs).toBe(1);

      c.set(s1, 2);
      await settle();
      expect(runs).toBe(2);

      resolve(42);
      await settle();
      expect(observed).toBe(null);
    });

    test("after settle, waiter reacts to future task changes", async () => {
      const s1 = c.signal(1);
      const taskA = c.task((c) => {
        return Promise.resolve(c.get(s1) * 10);
      });
      await settle();
      expect(c.peek(taskA)).toBe(10);

      let observed = null;
      let runs = 0;
      c.spawn((c) => {
        runs++;
        c.suspend(taskA, (v) => {
          observed = v;
        });
      });
      await settle();
      expect(observed).toBe(10);
      expect(runs).toBe(1);

      c.set(s1, 2);
      await settle();
      expect(c.peek(taskA)).toBe(20);
      await settle();
      expect(runs).toBe(2);
      expect(observed).toBe(20);
    });

    test("multiple waiters on the same task", async () => {
      let resolve!: (value?: unknown) => void;
      const taskA = c.task((c) => {
        return new Promise((r) => {
          resolve = r;
        });
      });

      let obs1 = null,
        obs2 = null;
      c.spawn((c) => {
        c.suspend(taskA, (v) => {
          obs1 = v;
        });
      });
      c.spawn((c) => {
        c.suspend(taskA, (v) => {
          obs2 = v;
        });
      });
      await settle();
      expect(obs1).toBe(null);
      expect(obs2).toBe(null);

      resolve(77);
      await settle();
      expect(obs1).toBe(77);
      expect(obs2).toBe(77);
    });

    test("task waiting on another task (chained)", async () => {
      let resolve!: (value: number) => void;
      const taskA = c.task((c) => {
        return new Promise<number>((r) => {
          resolve = r;
        });
      });
      const taskB = c.task((c) => {
        c.suspend(taskA, (val) => {
          return val * 2;
        });
      });

      expect(taskB.is(Status.Loading)).toBe(true);

      resolve(5);
      await settle();
      expect(c.peek(taskA)).toBe(5);
      await settle();
      expect(c.peek(taskB)).toBe(10);
    });

    test("error propagation: task rejects, waiter's onReject receives error", async () => {
      const taskA = c.task((c) => {
        return Promise.reject(new Error("fail"));
      });
      await settle();
      expect(taskA.is(Status.Error)).toBe(true);

      let caught = null;
      c.spawn((c) => {
        c.suspend(
          taskA,
          () => {},
          (e) => {
            caught = e;
            c.suspend(tick(), () => {});
          }
        );
      });
      await settle();
      expect(caught!.type).toBe(2);
      expect(caught!.error).toBeInstanceOf(Error);
      expect(caught!.error.message).toBe("fail");
    });

    test("dispose waiter while waiting: no crash", async () => {
      let resolve!: (value?: unknown) => void;
      const taskA = c.task((c) => {
        return new Promise((r) => {
          resolve = r;
        });
      });

      let observed = null;
      const r = c.root((r) => {
        r.spawn((c) => {
          c.suspend(taskA, (v) => {
            observed = v;
          });
        });
      });
      await settle();
      expect(observed).toBe(null);

      c.dispose(r);
      resolve(42);
      await settle();
      expect(observed).toBe(null);
      expect(c.peek(taskA)).toBe(42);
    });
  });

  describe("loading suppresses downstream", () => {
    test("effect does not re-run when a task dependency changes while loading", async () => {
      let resolve1, resolve2!: (value: number | PromiseLike<number>) => void;
      const s1 = c.signal(1);
      let taskRuns = 0;
      const c1 = c.task((c) => {
        taskRuns++;
        const v = c.get(s1);
        if (v === 1) {
          return new Promise((r) => {
            resolve1 = r;
          });
        }
        return new Promise((r) => {
          resolve2 = r;
        });
      }, 0);
      let effectRuns = 0;

      c.effect((c) => {
        c.get(c1);
        effectRuns++;
      });

      expect(effectRuns).toBe(1);
      expect(c1.is(Status.Loading)).toBe(true);
      expect(taskRuns).toBe(1);

      /**
       * Update s1 while the task is still loading. The task
       * re-executes (fires a new promise), but the downstream
       * effect must NOT be notified because the task is still
       * loading — its value hasn't settled yet.
       */
      c.set(s1, 2);
      await settle();

      expect(taskRuns).toBe(2);
      expect(effectRuns).toBe(1);

      resolve2(42);
      await settle();

      /** Now the task has settled — the effect should run. */
      expect(effectRuns).toBe(2);
    });

    test("chained computes: intermediate task loading blocks downstream effect", async () => {
      let resolve!: (value: number) => void;
      const s1 = c.signal(1);
      const c1 = c.task((c) => {
        const v = c.get(s1);
        return new Promise<number>((r) => {
          resolve = r;
        });
      }, 0);
      const c2 = c.compute((c) => c.get(c1) * 10);
      let runs = 0;
      let observed: number | undefined = void 0;

      c.effect((c) => {
        observed = c.get(c2);
        runs++;
      });

      expect(runs).toBe(1);
      expect(observed).toBe(0);

      /** Changing s1 while task is loading should not propagate. */
      c.set(s1, 2);
      await settle();

      expect(runs).toBe(1);

      resolve(5);
      await settle();

      expect(runs).toBe(2);
      expect(observed).toBe(50);
    });

    test("multiple dep changes while loading do not cause multiple effect runs", async () => {
      let resolve!: (value: number) => void;
      const s1 = c.signal(1);
      const s2 = c.signal(10);
      const c1 = c.task((c) => {
        const a = c.get(s1);
        const b = c.get(s2);
        return new Promise<number>((r) => {
          resolve = r;
        });
      }, 0);
      let runs = 0;

      c.effect((c) => {
        c.get(c1);
        runs++;
      });

      expect(runs).toBe(1);

      /**
       * Two dependency updates while loading — neither should
       * cause an extra effect run.
       */
      c.set(s1, 2);
      await settle();
      c.set(s2, 20);
      await settle();

      expect(runs).toBe(1);

      resolve(99);
      await settle();

      expect(runs).toBe(2);
    });
  });

  describe("pending", () => {
    test("returns true when task is loading", async () => {
      let resolve!: (value?: unknown) => void;
      const taskA = c.task((c) => {
        return new Promise((r) => { resolve = r; });
      });
      let result = null;

      c.effect((c) => {
        result = c.loading(taskA);
      });

      expect(result).toBe(true);

      resolve(42);
      await settle();

      expect(result).toBe(false);
    });

    test("returns false when task is settled", async () => {
      const taskA = c.task((c) => Promise.resolve(10));
      await settle();

      let result = null;
      c.effect((c) => {
        result = c.loading(taskA);
      });
      expect(result).toBe(false);
    });

    test("subscribes to the task: effect re-runs on settle", async () => {
      let resolve!: (value?: unknown) => void;
      const taskA = c.task((c) => {
        return new Promise((r) => { resolve = r; });
      });
      let runs = 0;
      let observed = null;

      c.effect((c) => {
        runs++;
        if (c.loading(taskA)) {
          return;
        }
        observed = c.get(taskA);
      });

      expect(runs).toBe(1);
      expect(observed).toBe(null);

      resolve(42);
      await settle();

      expect(runs).toBe(2);
      expect(observed).toBe(42);
    });

    test("works with array of tasks", async () => {
      let resolveA!: (value: number) => void, resolveB!: (value: number) => void;
      const taskA = c.task((c) => new Promise<number>((r) => { resolveA = r; }));
      const taskB = c.task((c) => new Promise<number>((r) => { resolveB = r; }));

      let runs = 0;
      let observed = null;

      c.effect((c) => {
        runs++;
        if (c.loading([taskA, taskB])) {
          return;
        }
        observed = c.get(taskA) + c.get(taskB);
      });

      expect(runs).toBe(1);
      expect(observed).toBe(null);

      resolveA(10);
      await settle();
      /** Still pending because taskB is loading. */
      expect(runs).toBe(2);
      expect(observed).toBe(null);

      resolveB(20);
      await settle();
      expect(runs).toBe(3);
      expect(observed).toBe(30);
    });

    test("a task that loads again tells its readers, then settles", async () => {
      const page = c.signal(1);
      const t = c.task(page, (n, c) => {
        c.suspend(Promise.resolve(), () => n);
      });
      await settle();
      const seen: string[] = [];
      c.effect((c) => {
        const n = c.get(t);
        seen.push(c.loading(t) ? `${n} loading` : `${n}`);
      });
      c.set(page, 2);
      await settle();
      expect(seen).toEqual(["1", "1 loading", "2"]);
    });

    test("an unbound task read only through c.loading() is seen loading again", async () => {
      const page = c.signal(1);
      const t = c.task((c) => {
        const n = c.get(page);
        c.suspend(Promise.resolve(), () => n);
      });
      await settle();
      const seen: boolean[] = [];
      c.effect((c) => {
        seen.push(c.loading(t));
      });
      c.set(page, 2);
      await settle();
      expect(seen).toEqual([false, true, false]);
    });

    test("a callback suspend that loads again tells its readers", () => {
      const name = c.signal("a");
      let resolve!: () => void;
      const t = c.task(name, (n, c) => {
        c.suspend((res) => { resolve = () => res(n); });
      });
      resolve();
      const seen: (string | void)[] = [];
      c.effect((c) => {
        seen.push(c.loading(t) ? "loading" : c.get(t));
      });
      c.set(name, "b");
      resolve();
      expect(seen).toEqual(["a", "loading", "b"]);
    });

    test("a settle to the same value still ends the loading", async () => {
      const page = c.signal(1);
      const t = c.task(page, (_, c) => {
        c.suspend(Promise.resolve(), () => "same");
      });
      await settle();
      const seen: boolean[] = [];
      c.effect((c) => {
        seen.push(c.loading(t));
      });
      c.set(page, 2);
      await settle();
      expect(seen).toEqual([false, true, false]);
    });

    test("a task that runs again while loading doesn't tell its readers twice", async () => {
      const page = c.signal(1);
      let resolve!: () => void;
      const t = c.task(page, (n, c) => new Promise((r) => { resolve = () => r(n); }));
      resolve();
      await settle();
      let runs = 0;
      c.effect((c) => {
        c.loading(t);
        runs++;
      });
      c.set(page, 2);
      expect(runs).toBe(2);
      c.set(page, 3);
      expect(runs).toBe(2);
      resolve();
      await settle();
      expect(runs).toBe(3);
      expect(c.peek(t)).toBe(3);
    });

    test("a spawn waiting on a task that loads again stays suspended", async () => {
      const page = c.signal(1);
      let resolve!: () => void;
      const t = c.task(page, (n, c) => new Promise((r) => { resolve = () => r(n); }));
      const seen: unknown[] = [];
      let runs = 0;
      c.spawn((c) => {
        runs++;
        c.suspend(t, (v) => {
          seen.push(v);
        });
      });
      c.set(page, 2);
      expect(runs).toBe(1);
      resolve();
      await settle();
      expect(seen).toEqual([2]);
      expect(runs).toBe(1);
    });

    test("c.loading() with no argument: is anything read so far loading", async () => {
      const id = c.signal(1);
      const user = c.task(id, (n, c) => {
        c.suspend(Promise.resolve(), () => "user" + n);
      });
      const posts = c.task(id, (n, c) => {
        c.suspend(Promise.resolve(), () => {
          c.suspend(Promise.resolve(), () => "posts" + n);
        });
      });
      const seen: string[] = [];
      c.effect((c) => {
        const u = c.get(user);
        const p = c.get(posts);
        seen.push(c.loading() ? "loading" : `${u} ${p}`);
      });
      await settle();
      await settle();
      c.set(id, 2);
      await settle();
      await settle();
      /** user settles first: the effect runs again, posts still loading. */
      expect(seen).toEqual([
        "loading", "loading", "user1 posts1",
        "loading", "loading", "user2 posts2"
      ]);
    });

    test("c.loading() only counts what was read before it", async () => {
      let resolve!: (value?: unknown) => void;
      const t = c.task((c) => new Promise((r) => { resolve = r; }));
      const seen: boolean[][] = [];
      c.effect((c) => {
        const before = c.loading();
        c.get(t);
        seen.push([before, c.loading()]);
      });
      expect(seen).toEqual([[false, true]]);
      resolve(1);
      await settle();
      expect(seen[seen.length - 1]).toEqual([false, false]);
    });

    test("c.loading() in a first run sees a loading dep that isn't the first read", async () => {
      const ready = c.signal("ready");
      let resolve!: (value?: unknown) => void;
      const t = c.task((c) => new Promise((r) => { resolve = r; }));
      let seen = null;
      c.effect((c) => {
        c.get(ready);
        c.get(t);
        seen = c.loading();
      });
      expect(seen).toBe(true);
      resolve(1);
      await settle();
      expect(seen).toBe(false);
    });

    test("c.loading() ignores a dep of the last run that this run didn't read", async () => {
      const id = c.signal(1);
      const useTask = c.signal(true);
      const t = c.task(id, (n, c) => {
        c.suspend(Promise.resolve(), () => n);
      });
      await settle();
      const s = c.signal("plain");
      const seen: boolean[] = [];
      c.effect((c) => {
        c.get<string | void>(c.get(useTask) ? t : s);
        seen.push(c.loading());
      });
      /** t loads again, and the effect sees it. */
      c.set(id, 2);
      /** While t loads, the effect stops reading it. */
      c.set(useTask, false);
      expect(t.is(Status.Loading)).toBe(true);
      expect(seen).toEqual([false, true, false]);
    });


    test("c.loading() in a stable node and in a bound one", async () => {
      const id = c.signal(1);
      const t = c.task(id, (n, c) => {
        c.suspend(Promise.resolve(), () => n);
      });
      await settle();
      const stable: boolean[] = [];
      const bound: boolean[] = [];
      c.effect((c) => {
        c.get(t);
        stable.push(c.loading());
      }, Mode.Stable);
      c.effect(t, (_, c) => {
        bound.push(c.loading());
      });
      c.set(id, 2);
      await settle();
      expect(stable).toEqual([false, true, false]);
      expect(bound).toEqual([false, true, false]);
    });

    test("c.loading() in a step sees the deps read in it", async () => {
      let resolve!: (value?: unknown) => void;
      const t = c.task((c) => new Promise((r) => { resolve = r; }));
      let seen = null;
      c.spawn((c) => {
        c.suspend(Promise.resolve(), () => {
          c.get(t);
          seen = c.loading();
        });
      });
      await settle();
      expect(seen).toBe(true);
      resolve(1);
    });

    test("task stays pull-based when no promise waiters", async () => {
      const s1 = c.signal(1);
      let taskRuns = 0;

      const taskA = c.task((c) => {
        taskRuns++;
        return Promise.resolve(c.get(s1) * 10);
      });
      await settle();
      expect(taskRuns).toBe(1);
      expect(c.peek(taskA)).toBe(10);

      /** Change dep but don't read taskA — should NOT re-run (pull). */
      c.set(s1, 2);
      await tick();
      expect(taskRuns).toBe(1);

      /** Reading it pulls the update. */
      c.peek(taskA);
      await settle();
      expect(taskRuns).toBe(2);
      expect(c.peek(taskA)).toBe(20);
    });

    test("task does not re-run until a spawn conditionally reads it", async () => {
      const toggle = c.signal(false);
      const source = c.signal(1);
      let taskRuns = 0;

      const task1 = c.task((cx) => {
        taskRuns++;
        return Promise.resolve(cx.get(source) * 10);
      }, 0);
      await settle();

      /** Task ran once on creation — that's expected. */
      expect(taskRuns).toBe(1);
      expect(c.peek(task1)).toBe(10);

      /** Invalidate the task's dep while no one reads it. */
      c.set(source, 2);
      await settle();
      expect(taskRuns).toBe(1);

      /** Spawn only reads task1 when toggle is true. */
      let observed = -1;
      c.spawn((cx) => {
        if (cx.get(toggle)) {
          cx.suspend(task1, (v) => {
            observed = v;
          });
        }
      });
      await settle();
      expect(observed).toBe(-1);

      /** Flip the toggle — spawn now reads the task, pulling it. */
      c.set(toggle, true);
      await settle();

      expect(taskRuns).toBe(2);
      expect(observed).toBe(20);
    });

    test("task stops running when spawn stops reading it", async () => {
      const toggle = c.signal(true);
      const source = c.signal(1);
      let taskRuns = 0;

      const task1 = c.task((cx) => {
        taskRuns++;
        return Promise.resolve(cx.get(source) * 10);
      }, 0);

      let observed = 0;
      c.spawn((cx) => {
        if (cx.get(toggle)) {
          cx.suspend(task1, (v) => {
            observed = v;
          });
        }
      });
      await settle();
      expect(taskRuns).toBe(1);
      expect(observed).toBe(10);

      /** Stop reading the task. */
      c.set(toggle, false);
      await settle();

      /** Change the task's dep — it should NOT re-run (nobody reads it). */
      let before = taskRuns;
      c.set(source, 2);
      await settle();
      expect(taskRuns).toBe(before);
    });

    test("unread task does not re-fire network-like work", async () => {
      const dep = c.signal("a");
      let fetches = 0;

      const task1 = c.task((cx) => {
        let val = cx.get(dep);
        fetches++;
        return Promise.resolve(val);
      }, "");
      await settle();

      /** Initial creation fires once. */
      expect(fetches).toBe(1);
      expect(c.peek(task1)).toBe("a");

      /** No one reads task1 — subsequent changes should not re-fire. */
      c.set(dep, "b");
      c.set(dep, "c");
      await settle();
      expect(fetches).toBe(1);

      /** Pull it — only one fetch for current value. */
      c.peek(task1);
      await settle();
      expect(fetches).toBe(2);
      expect(c.peek(task1)).toBe("c");
    });
  });
});

describe("EAGER tasks", () => {
  test("an EAGER task with a reader re-runs on change and its reader sees a synchronous new value", () => {
    const s = c.signal(1);
    const t = c.task((c) => {
      const v = c.get(s);
      return v > 10 ? Promise.resolve(v) : v * 2;
    }, 0, Mode.Eager);
    const seen: number[] = [];
    c.effect((c) => {
      seen.push(c.get(t));
    });
    expect(seen).toEqual([2]);
    c.set(s, 2);
    expect(c.peek(t)).toBe(4);
    expect(seen).toEqual([2, 4]);
  });

  test("an EAGER task that starts loading tells its c.loading() readers", async () => {
    const s = c.signal(1);
    const t = c.task((c) => {
      const v = c.get(s);
      return Promise.resolve(v);
    }, 0, Mode.Eager);
    await flush();
    const seen: ((number | boolean | Defect<unknown>)[])[] = [];
    c.effect((c) => {
      seen.push([c.loading(t), c.peek(t)]);
    });
    expect(seen).toEqual([[false, 1]]);
    c.set(s, 2);
    expect(t.is(Status.Loading)).toBe(true);
    expect(seen).toEqual([[false, 1], [true, 1]]);
    await flush();
    expect(seen).toEqual([[false, 1], [true, 1], [false, 2]]);
  });

  test("an EAGER task with no readers re-runs at once on its dep, aborting the old run, and a spawn later gets the newest value", async () => {
    /** README EAGER: computes and tasks re-evaluate at once on a change instead of on read. */
    const api = fakeApi();
    const id = c.signal(1);
    let t!: Task<unknown>;
    const r = c.root((r) => {
      t = r.task(id, (i, c) => c.suspend(api(i, c.controller().signal), (v) => v), void 0, Mode.Eager);
    });
    c.set(id, 2);
    expect(api.calls.map((x) => x.arg)).toEqual([1, 2]);
    expect(api.calls[0].aborted).toBe(true);
    api.calls[1].resolve("two");
    await flush();
    let got = null;
    const sp = c.spawn((c) => {
      c.suspend(t, (v: unknown) => {
        got = v;
      });
    });
    await flush();
    expect(got).toBe("two");
    c.dispose(sp);
    c.dispose(r);
  });

  test("an EAGER task whose sync re-run returns an equal value does not run its reader", () => {
    const s = c.signal(1);
    const t = c.task((c) => c.get(s) % 2, void 0, Mode.Eager);
    let runs = 0;
    c.effect((c) => {
      runs++;
      c.get(t);
    });
    expect(runs).toBe(1);
    c.set(s, 3);
    expect(runs).toBe(1);
    c.set(s, 4);
    expect(runs).toBe(2);
  });

  test("an EAGER task with no readers starts its re-run when a task it waited on re-settles", async () => {
    const s = c.signal(1);
    const src = c.task(s, (v, c) => {
      c.suspend(tick(), () => v);
    });
    const seen: void[] = [];
    const e = c.task((c) => {
      c.suspend(src, (v) => {
        seen.push(v);
        return v;
      });
    }, void 0, Mode.Eager);
    await flush();
    c.set(s, 2);
    await flush();
    expect(seen).toEqual([1, 2]);
    expect(c.peek(e)).toBe(2);
  });
});

describe("a loading task whose re-run ends synchronously", () => {
  test("a loading task whose re-run settles synchronously to an equal value tells its c.loading() readers", async () => {
    const mode = c.signal(0);
    const d = deferred();
    const t = c.task((c) => {
      if (c.get(mode) === 1) {
        return d.promise;
      }
      return 0;
    }, 0);
    const seen: boolean[] = [];
    c.effect((c) => {
      seen.push(c.loading(t));
    });
    expect(seen).toEqual([false]);
    c.set(mode, 1);
    expect(t.is(Status.Loading)).toBe(true);
    expect(seen).toEqual([false, true]);
    c.set(mode, 0);
    expect(t.is(Status.Loading)).toBe(false);
    expect(seen).toEqual([false, true, false]);
  });

  test("a spawn waiting on a loading task resumes when the task's re-run returns a sync value", async () => {
    const mode = c.signal(1);
    const d = deferred();
    const t = c.task((c) => (c.get(mode) === 1 ? d.promise : "sync"), 0);
    const seen: unknown[] = [];
    c.spawn((c) => {
      c.suspend(t, (v) => {
        seen.push(v);
      });
    });
    c.set(mode, 0);
    expect(c.peek(t)).toBe("sync");
    expect(t.is(Status.Loading)).toBe(false);
    await flush();
    expect(seen).toEqual(["sync"]);
  });

  test("a callback waiter on a loading task runs when the task's re-run returns a sync value", () => {
    const mode = c.signal(1);
    const d = deferred();
    const t = c.task((c) => (c.get(mode) === 1 ? d.promise : "sync"), 0);
    const seen: unknown[] = [];
    c.spawn((c) => {
      c.suspend(t, (v) => {
        seen.push(v);
      });
    });
    c.set(mode, 0);
    expect(seen).toEqual(["sync"]);
  });

  test("a task waiting on a loading task settles when the inner task's re-run returns a sync value", async () => {
    const mode = c.signal(1);
    const d = deferred();
    const t = c.task((c) => (c.get(mode) === 1 ? d.promise : "sync"), 0);
    const u = c.task((c) => c.suspend(t, (v) => "u:" + v), "");
    c.set(mode, 0);
    await flush();
    expect(u.is(Status.Loading)).toBe(false);
    expect(c.peek(u)).toBe("u:sync");
  });

  test("a loading task whose re-run throws synchronously fails its waiting spawn", async () => {
    const mode = c.signal(0);
    const d = deferred();
    const t = c.task((c) => {
      if (c.get(mode) === 1) {
        throw new Error("sync boom");
      }
      return d.promise;
    });
    const errs: string[] = [];
    const got: unknown[] = [];
    c.spawn((c) => {
      c.recover((e) => {
        errs.push((e.error as Error).message);
        return true;
      });
      c.suspend(t, (v) => {
        got.push(v);
      });
    });
    c.set(mode, 1);
    await flush();
    expect(got).toEqual([]);
    expect(errs).toEqual(["sync boom"]);
    expect(t.is(Status.Loading)).toBe(false);
    expect(t.is(Status.Error)).toBe(true);
  });

  test("a failed task that reloads and then re-runs to a sync value clears its error", async () => {
    const mode = c.signal(0);
    const t = c.task((c) => {
      const m = c.get(mode);
      if (m === 0) {
        throw new Error("first");
      }
      if (m === 1) {
        return new Promise(() => {});
      }
      return "fine";
    });
    const seen: ((string | boolean | null)[])[] = [];
    c.effect((c) => {
      seen.push([c.loading(t), c.error(t) ? (c.error(t)!.error as Error).message : null]);
    });
    expect(seen).toEqual([[false, "first"]]);
    c.set(mode, 1);
    expect(t.is(Status.Loading)).toBe(true);
    c.set(mode, 2);
    expect(t.is(Status.Error)).toBe(false);
    expect(c.peek(t)).toBe("fine");
    expect(seen[seen.length - 1]).toEqual([false, null]);
  });

  test("a c.loading() reader does not run again when a loading task re-runs into another wait", async () => {
    const s = c.signal(1);
    const a = c.task(() => "a");
    const d = deferred();
    const b = c.task((c) => d.promise);
    const t = c.task((c) => {
      c.get(s);
      return c.suspend(a, (av) => c.suspend(b, (bv) => av + bv));
    });
    const seen: boolean[] = [];
    c.effect((c) => {
      seen.push(c.loading(t));
    });
    expect(seen).toEqual([true]);
    c.set(s, 2);
    expect(seen).toEqual([true]);
    d.resolve("b");
    await flush();
    expect(seen).toEqual([true, false]);
    expect(c.peek(t)).toBe("ab");
  });
});

describe("c.loading() and c.error() over tasks", () => {
  test("zero-arg c.loading() does not subscribe to anything", async () => {
    const d = deferred();
    const t = c.task((c) => d.promise, 0);
    let runs = 0;
    c.effect((c) => {
      runs++;
      c.loading();
    });
    d.resolve(1);
    await flush();
    expect(runs).toBe(1);
  });

  test("c.loading([]) is false", () => {
    let got;
    c.effect((c) => {
      got = c.loading([]);
    });
    expect(got).toBe(false);
  });

  test("c.loading([failed, loading]) is true and does not throw", () => {
    let got;
    let g!: ReturnType<typeof gate>;
    const r = c.root((r) => {
      const bad = r.task(() => {
        throw new Error("x");
      });
      g = gate(r);
      r.effect((cx) => {
        got = cx.loading([bad, g.task]);
      });
    });
    expect(got).toBe(true);
    c.dispose(r);
  });

  test("zero-arg c.loading() after a callback suspend on a loading task is false: the wait is not a read", () => {
    const d = deferred();
    const t = c.task((c) => d.promise);
    let before;
    c.spawn((c) => {
      c.suspend(t, () => {});
      before = c.loading();
    });
    expect(before).toBe(false);
  });

  test("c.loading(task) in a step subscribes: the spawn runs again when the task settles", async () => {
    /** README: "c.loading(sender) subscribes to a sender and returns true if it is loading." */
    const log: string[] = [];
    let g!: ReturnType<typeof gate>;
    const r = c.root((r) => {
      g = gate(r);
      r.spawn((cx) => {
        cx.suspend(Promise.resolve(), () => {
          log.push(cx.loading(g.task) ? "loading" : "ready");
        });
      });
    });
    await flush();
    expect(log).toEqual(["loading"]);
    g.resolve(1);
    await flush();
    expect(log).toEqual(["loading", "ready"]);
    c.dispose(r);
  });
});

describe("STABLE tasks over async first runs", () => {
  test("a STABLE task tracks a read made in a step callback on its first run", async () => {
    const s = c.signal(1);
    let runs = 0;
    const t = c.task((c) => {
      runs++;
      return c.suspend(tick(), () => c.get(s) * 10);
    }, 0, Mode.Stable);
    await flush();
    expect(c.peek(t)).toBe(10);
    c.set(s, 2);
    c.peek(t);
    await flush();
    expect(runs).toBe(2);
    expect(c.peek(t)).toBe(20);
  });

  test("a STABLE task keeps the task it suspends on", async () => {
    const s = c.signal(1);
    const t = c.task((cx) => cx.get(s) * 10);
    let runs = 0;
    const outer = c.task((cx) => {
      runs++;
      return cx.suspend(t, (v) => v);
    }, void 0, Mode.Stable);
    const e = c.effect((cx) => {
      cx.get(outer);
    });
    await flush();
    const before = runs;
    c.set(s, 2);
    c.peek(outer);
    await flush();
    expect(runs).toBe(before + 1);
    expect(c.peek(outer)).toBe(20);
    c.dispose(e);
  });

  test("a STABLE task tracks a read in the step of a callback resolved synchronously", () => {
    const s = c.signal(1);
    let runs = 0;
    const t = c.task((c) => {
      runs++;
      c.suspend((resolve) => resolve(0), () => c.get(s) * 10);
    }, 0, Mode.Stable);
    expect(c.peek(t)).toBe(10);
    c.set(s, 2);
    expect(c.peek(t)).toBe(20);
    expect(runs).toBe(2);
  });

  test("a STABLE task re-run during its first activation tracks again from scratch", async () => {
    const a = c.signal(1);
    const b = c.signal(10);
    const x = c.signal(0);
    const d = deferred();
    let runs = 0;
    const t = c.task((c) => {
      runs++;
      const v = c.get(a);
      if (v === 1) {
        c.get(x);
      }
      c.suspend(v === 1 ? d.promise : tick(), () => v + c.get(b));
    }, 0, Mode.Stable);
    c.peek(t);
    expect(t.is(Status.Loading)).toBe(true);
    c.set(a, 2);
    c.peek(t);
    await flush();
    expect(c.peek(t)).toBe(12);
    expect(runs).toBe(2);
    c.set(x, 1);
    c.peek(t);
    await flush();
    expect(runs).toBe(2);
    c.set(b, 20);
    c.peek(t);
    await flush();
    expect(runs).toBe(3);
    expect(c.peek(t)).toBe(22);
    c.set(a, 3);
    c.peek(t);
    await flush();
    expect(runs).toBe(4);
    expect(c.peek(t)).toBe(23);
  });

  test("a STABLE spawn whose first activation is a callback setup tracks a read made in the step it resolves to", () => {
    const s = c.signal(0);
    let fire!: (value?: unknown) => void;
    let runs = 0;
    const r = c.root((r) => {
      r.spawn(
        (cx) => {
          runs++;
          cx.suspend((res) => {
            fire = res;
          }, () => {
            cx.get(s);
          });
        },
        Mode.Stable
      );
    });
    fire();
    c.set(s, 1);
    expect(runs).toBe(2);
    c.dispose(r);
  });

  test("a STABLE task does not start tracking a settled node it first waits on in a later step of a later run", async () => {
    const s = c.signal(0);
    const other = c.signal(10);
    const t2 = c.compute((c) => c.get(other));
    let runs = 0;
    const t = c.task(
      (c) => {
        runs++;
        const v = c.get(s);
        c.suspend(tick(), () => {
          if (v > 0) {
            c.suspend(t2, (w) => v + w);
            return;
          }
          return v;
        });
      },
      void 0,
      Mode.Stable
    );
    await flush();
    c.set(s, 1);
    c.peek(t);
    await flush();
    expect(c.peek(t)).toBe(11);
    expect(runs).toBe(2);
    c.set(other, 20);
    c.peek(t);
    await flush();
    expect(runs).toBe(2);
  });
});

describe("controller across a run", () => {
  test("a completed spawn's controller is not aborted until the spawn re-runs", async () => {
    const s = c.signal(0);
    const ctrls: AbortController[] = [];
    c.spawn((c) => {
      c.get(s);
      ctrls.push(c.controller());
      c.suspend(tick(), () => {});
    });
    await flush();
    expect(ctrls[0].signal.aborted).toBe(false);
    c.set(s, 1);
    expect(ctrls[0].signal.aborted).toBe(true);
    expect(ctrls[1].signal.aborted).toBe(false);
  });

  test("c.controller() in a step callback is the fn's controller, and is aborted when the task re-runs", async () => {
    const s = c.signal(0);
    const ctrls: AbortController[][] = [];
    const t = c.task((c) => {
      c.get(s);
      const a = c.controller();
      return c.suspend(Promise.resolve(), () => {
        ctrls.push([a, c.controller()]);
        return c.suspend(new Promise(() => {}), () => {});
      });
    });
    c.effect((c) => {
      c.loading(t);
    });
    await flush();
    expect(ctrls[0][0]).toBe(ctrls[0][1]);
    expect(ctrls[0][0].signal.aborted).toBe(false);
    c.set(s, 1);
    expect(ctrls[0][0].signal.aborted).toBe(true);
  });

  test("c.controller() inside a setup function is the fn's controller, aborted when the node re-runs", async () => {
    const s = c.signal(0);
    const pairs: AbortController[][] = [];
    const r = c.root((r) => {
      const t = r.task((cx) => {
        cx.get(s);
        const outer = cx.controller();
        cx.suspend(() => {
          pairs.push([outer, cx.controller()]);
        });
      });
      r.effect((cx) => {
        cx.loading(t);
      });
    });
    c.set(s, 1);
    expect(pairs.length).toBe(2);
    expect(pairs[0][0]).toBe(pairs[0][1]);
    expect(pairs[0][0].signal.aborted).toBe(true);
    c.dispose(r);
  });

  test("an abort listener that writes a signal the task reads re-runs it once more, after the current run", async () => {
    const s = c.signal(0);
    const flag = c.signal(0);
    let runs = 0;
    const r = c.root((r) => {
      const t = r.task((cx) => {
        runs++;
        cx.get(s);
        cx.get(flag);
        const ctl = cx.controller();
        ctl.signal.addEventListener("abort", () => cx.set(flag, 1));
        cx.suspend(new Promise(() => {}), (v) => v);
      });
      r.effect((cx) => cx.get(t));
    });
    expect(runs).toBe(1);
    c.set(s, 1);
    await flush();
    /** Run 2 from s; its abort of run 1 wrote flag=1 -> run 3; run 3's abort of run 2 writes 1 again: no change. */
    expect(runs).toBe(3);
    c.dispose(r);
  });
});

describe("version across a run", () => {
  test("a setup-form task's c.version() is the same in the setup and in a resolve made later", async () => {
    const versions: number[] = [];
    let fire!: () => void;
    const r = c.root((r) => {
      const t = r.task((cx) => {
        versions.push(cx.version());
        cx.suspend((res) => {
          fire = () => {
            versions.push(cx.version());
            res(1);
          };
        });
      });
      r.effect((cx) => cx.get(t));
    });
    fire();
    expect(versions[0]).toBe(versions[1]);
    c.dispose(r);
  });

  test("a spawn disposed while a plain promise's callback is pending sees its version change, so the README's stale check bails out", async () => {
    const d = deferred();
    let version = 0;
    let check = null;
    const app = c.root((c) => {
      c.spawn((c) => {
        version = c.version();
        d.promise.then(() => {
          check = c.version() !== version ? "stale" : "current";
        });
      });
    });
    c.dispose(app);
    d.resolve();
    await flush();
    expect(check).toBe("stale");
  });

  test("a shielded spawn disposed during its run keeps its version until the run ends", async () => {
    const d = deferred();
    let version = 0;
    let check = null;
    const app = c.root((c) => {
      c.spawn((c) => {
        c.shield(true);
        version = c.version();
        c.suspend(d.promise, () => {
          check = c.version() !== version ? "stale" : "current";
        });
      });
    });
    c.dispose(app);
    d.resolve();
    await flush();
    expect(check).toBe("current");
  });
});

describe("a soft shield in async runs", () => {

  test("a reader sees a task start loading again when a dep changed during its soft-shielded fetch", async () => {
    const tok = c.signal("a");
    const ds: Deferred<void>[] = [];
    const t = c.task((c) => {
      const v = c.get(tok);
      c.shield();
      const d = deferred<void>();
      ds.push(d);
      c.suspend(d.promise, () => v);
    });
    const seen: ((boolean | void)[])[] = [];
    c.effect((c) => {
      seen.push([c.loading(t), c.get(t)]);
    });
    c.set(tok, "b");
    ds[0].resolve();
    await flush();
    expect(t.is(Status.Loading)).toBe(true);
    ds[1].resolve();
    await flush();
    expect(seen).toEqual([
      [true, void 0],
      [false, "a"],
      [true, "a"],
      [false, "b"]
    ]);
  });

  test("a soft-shielded task whose dep changed, disposed by a reader during its settle, is not run again", async () => {
    /** A disposed node never runs again, though a soft shield held back a re-run. */
    const s = c.signal(1);
    const d = deferred<string>();
    let t!: Task<unknown>;
    const r = c.root((r) => {
      t = r.task((cx) => {
        cx.get(s);
        cx.shield();
        cx.suspend(d.promise, (v) => v);
      });
      r.effect((cx) => {
        if (cx.get(t) === "done") {
          cx.dispose(t);
        }
      });
    });
    c.set(s, 2);
    d.resolve("done");
    await flush();
    expect(t.is(Status.Disposed)).toBe(true);
    expect(t.is(Status.Error)).toBe(false);
    c.dispose(r);
  });
});

describe("waiting on a task", () => {
  test("a spawn waiting on a reloaded task is resumed even when the task settles to an equal value", async () => {
    /** README Task: "They run again when it settles, even to an equal value." */
    const s = c.signal(0);
    const ds = [deferred(), deferred()];
    const log: unknown[] = [];
    const r = c.root((r) => {
      const t = r.task((cx) => ds[cx.get(s)].promise);
      r.spawn((cx) => {
        cx.suspend(t, (v) => {
          log.push(v);
        });
      });
    });
    ds[0].resolve("same");
    await flush();
    c.set(s, 1);
    ds[1].resolve("same");
    await flush();
    expect(log).toEqual(["same", "same"]);
    c.dispose(r);
  });

  test("a task that goes back to loading right after it settles: the spawn waits for the new value", async () => {
    /** README Task: readers run when the task starts loading again. */
    const id = c.signal(1);
    const reqs: Deferred<string>[] = [];
    const got: unknown[] = [];
    const r = c.root((r) => {
      const t = r.task(id, (i, c) => {
        const d = deferred<string>();
        reqs.push(d);
        c.suspend(d.promise, (v) => v);
      });
      r.spawn((c) => {
        c.suspend(t, (v) => {
          got.push(v);
        });
      });
    });
    reqs[0].resolve("one");
    /** The task settles a few microtasks after resolve; change id right after that. */
    await tick();
    await tick();
    await tick();
    c.set(id, 2);
    await flush();
    reqs[1].resolve("two");
    await flush();
    expect(got[got.length - 1]).toBe("two");
    expect(got.filter((x) => x === "two").length).toBe(1);
    c.dispose(r);
  });

  test("a spawn that waits on one task then another re-runs when the first reloads while it waits on the second", async () => {
    /** README Task: the spawn subscribed to the first at its settle; its reload re-runs the spawn, and the old run is dropped. */
    const id = c.signal(1);
    const reqsA: Deferred<string>[] = [];
    const b = deferred<string>();
    const log: string[] = [];
    const r = c.root((r) => {
      const ta = r.task(id, (i, c) => {
        const d = deferred<string>();
        reqsA.push(d);
        c.suspend(d.promise, (v) => v);
      });
      const tb = r.task((c) => c.suspend(b.promise, (v) => v));
      r.spawn((c) => {
        c.suspend(ta, (x) => {
          c.suspend(tb, (y) => {
            log.push(x + y);
          });
        });
      });
    });
    reqsA[0].resolve("a1");
    await flush();
    c.set(id, 2);
    b.resolve("b");
    await flush();
    expect(log).toEqual([]);
    reqsA[1].resolve("a2");
    await flush();
    expect(log).toEqual(["a2b"]);
    c.dispose(r);
  });

  test("a spawn waiting on a stale settled lazy task waits for its new run instead of taking the old value", async () => {
    const id = c.signal(1);
    const t = c.task((c) => {
      const v = c.get(id);
      c.suspend(tick(), () => "v" + v);
    });
    await flush();
    expect(c.peek(t)).toBe("v1");
    c.set(id, 2);
    const got: void[] = [];
    c.spawn((c) => {
      c.suspend(t, (v) => {
        got.push(v);
      });
    });
    await flush();
    expect(got).toEqual(["v2"]);
  });

  test("a reader that is both a sub and a waiter of a task runs once per reload start and once per settle", async () => {
    const id = c.signal(1);
    const ds: Deferred<unknown>[] = [];
    const t = c.task((c) => {
      c.get(id);
      const d = deferred();
      ds.push(d);
      return d.promise;
    });
    let runs = 0;
    const got: unknown[] = [];
    c.spawn((c) => {
      runs++;
      c.suspend(t, (v) => {
        got.push(v);
      });
    });
    ds[0].resolve("a");
    await flush();
    expect(runs).toBe(1);
    expect(got).toEqual(["a"]);
    c.set(id, 2);
    expect(runs).toBe(2);
    ds[1].resolve("b");
    await flush();
    expect(runs).toBe(2);
    expect(got).toEqual(["a", "b"]);
  });

  test("a spawn waiting on its own child task gets its value, and re-running disposes the child without failing the new run", async () => {
    const s = c.signal(0);
    const log: (string | void)[] = [];
    c.spawn((c) => {
      c.recover((e) => {
        log.push("recover " + (e.error as Error).message);
      });
      const v = c.get(s);
      const child = c.task((c) => {
        c.suspend(tick(), () => v * 10);
      });
      c.suspend(child, (w) => {
        log.push(w);
      });
    });
    await flush();
    c.set(s, 1);
    await flush();
    expect(log).toEqual([0, 10]);
  });

  test("a waiting spawn's step runs at the task's settle, before a reader of the task disposes the spawn", async () => {
    /** The await form never resumed here: the reader disposed the spawn
     *  in the window before the await resumed. A step has no such window:
     *  it runs when the task settles, before the task's readers run, so
     *  it is not stale yet. The reader then disposes the spawn. */
    const g = deferred();
    const log: string[] = [];
    const show = c.signal(true);
    let sp!: Spawn;
    const r = c.root((r) => {
      const t = r.task((cx) => cx.suspend(g.promise, (v) => v));
      r.effect((cx) => {
        if (cx.get(show)) {
          sp = cx.spawn((c2) => {
            c2.suspend(t, (v) => {
              log.push("got " + v);
            });
          });
        }
      });
      r.effect((cx) => {
        if (cx.get(t) === 1) {
          cx.set(show, false);
        }
      });
    });
    g.resolve(1);
    await flush();
    expect(log).toEqual(["got 1"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });

  test("a spawn waiting on a failed task without onReject goes to its c.recover(), and recovers when the task succeeds", async () => {
    /** README c.recover(): a rejected promise is a panic; README Spawn: re-runs when dependencies change (the task it waited on). */
    const id = c.signal(1);
    const reqs: Deferred<string>[] = [];
    const log: string[] = [];
    const r = c.root((r) => {
      const t = r.task(id, (i, c) => {
        const d = deferred<string>();
        reqs.push(d);
        c.suspend(d.promise, (v) => v);
      });
      r.spawn((c) => {
        c.recover((err) => {
          log.push("recover:" + msg(err));
        });
        c.suspend(t, (v) => {
          log.push("ok:" + v);
        });
      });
    });
    reqs[0].reject(new Error("bad"));
    await flush();
    c.set(id, 2);
    reqs[1].resolve("good");
    await flush();
    expect(log).toEqual(["recover:bad", "ok:good"]);
    c.dispose(r);
  });

  test("a change in the middle of a three-deep chain still in flight lands only the final value", async () => {
    /** README Task: "The old promise is discarded if still pending. When the new result arrives, the spawn re-runs." */
    const id = c.signal(1);
    const reqs: [number, Deferred<string>][] = [];
    const rendered: string[] = [];
    const r = c.root((r) => {
      const a = r.task(id, (i, c) => {
        const d = deferred<string>();
        reqs.push([i, d]);
        c.suspend(d.promise, (v) => v);
      });
      const b = r.task((c) => c.suspend(a, (v) => "b(" + v + ")"));
      const cc = r.task((c) => c.suspend(b, (v) => "c(" + v + ")"));
      r.spawn((c) => {
        c.suspend(cc, (v) => {
          rendered.push(v);
        });
      });
    });
    c.set(id, 2);
    reqs[0][1].resolve("one");
    await flush(20);
    expect(rendered).toEqual([]);
    reqs[1][1].resolve("two");
    await flush(20);
    expect(rendered).toEqual(["c(b(two))"]);
    c.dispose(r);
  });
});

describe("wait cycles", () => {
  test("two tasks waiting on each other fail with a Cycle detected PANIC instead of staying loading", async () => {
    const go = c.signal(false);
    let b!: Task<number>;
    const a = c.task((c) => {
      if (c.get(go)) {
        c.suspend(b, (v) => v);
        return;
      }
      c.suspend(tick(), () => 1);
    }, 0);
    b = c.task((c) => {
      c.suspend(tick(), () => c.suspend(a, (v) => v));
    }, 0);
    await flush();
    c.set(go, true);
    c.peek(a);
    await flush(20);
    expect(a.is(Status.Loading) || b.is(Status.Loading)).toBe(false);
    const errs = [a, b].filter((t) => t.is(Status.Error)).map((t) => String((c.peek(t) as Defect<Error>).error.message));
    expect(errs.some((m) => m.includes("Cycle detected"))).toBe(true);
  });

  test("a three-task wait cycle fails with Cycle detected instead of staying loading", async () => {
    const gate = deferred();
    let a, b!: Task<0 | undefined>, cc!: Task<0 | undefined>;
    const go = c.signal(false);
    a = c.task((c) => {
      if (!c.get(go)) return 0;
      c.suspend(gate.promise, () => c.suspend(b, (v) => v));
    });
    b = c.task((c) => {
      if (!c.get(go)) return 0;
      c.suspend(gate.promise, () => c.suspend(cc, (v) => v));
    });
    /** cc closes the cycle last: two more ticks after the gate. */
    cc = c.task((c) => {
      if (!c.get(go)) return 0;
      c.suspend(gate.promise, () =>
        c.suspend(tick().then(tick), () => c.suspend(a, (v) => v))
      );
    });
    c.effect((c) => {
      c.loading([a, b, cc]);
    });
    c.set(go, true);
    gate.resolve();
    await flush(30);
    expect(a.is(Status.Loading) || b.is(Status.Loading) || cc.is(Status.Loading)).toBe(false);
    expect(cc.is(Status.Error)).toBe(true);
    expect(c.peek(c.task((c) => {
      const e = c.error(cc);
      return e && (e.error as Error).message;
    }))).toBe("Cycle detected");
  });

  test("waiting on a task that once waited on you, but has settled, is not a cycle", async () => {
    const da = deferred<number>();
    const s = c.signal(0);
    const a = c.task((c) => da.promise);
    const b = c.task((c) => {
      c.suspend(a, (v) => v + 1);
    });
    da.resolve(1);
    await flush();
    expect(c.peek(b)).toBe(2);
    /** Now a waits on b, which has settled. */
    const x = c.task((c) => {
      c.get(s);
      c.suspend(b, (v) => v);
    });
    await flush();
    expect(c.peek(x)).toBe(2);
    expect(x.is(Status.Error)).toBe(false);
  });

  test("a cycle closed in a later step fails both tasks, and they recover once it is broken", async () => {
    const link = c.signal(true);
    let b!: Task<string>;
    const a = c.task((c) => c.suspend(tick(), () => c.suspend(b, (v) => "a:" + v)));
    b = c.task((c) => {
      if (c.get(link)) {
        return c.suspend(tick(), () => c.suspend(a, (v) => "b:" + v));
      }
      return "b";
    });
    await flush();
    expect(a.is(Status.Loading)).toBe(false);
    expect(b.is(Status.Loading)).toBe(false);
    expect(a.is(Status.Error) && b.is(Status.Error)).toBe(true);
    c.set(link, false);
    await flush();
    c.peek(a);
    await flush();
    expect(c.peek(b)).toBe("b");
    expect(c.peek(a)).toBe("a:b");
  });

  test("a task waiting on a spawn that waits on it fails with Cycle detected", async () => {
    const d = deferred();
    const s = c.signal(0);
    let sp!: Spawn;
    const t = c.task(s, (v, c) => {
      if (v === 1) {
        // @ts-expect-error: c.suspend() takes no spawn; the cycle through one must still fail.
        c.suspend(sp, (w) => w);
        return;
      }
      c.suspend(d.promise, (w) => w);
    });
    sp = c.spawn((c) => {
      c.recover(() => {});
      c.suspend(t, () => {});
    });
    c.set(s, 1);
    c.peek(t);
    await flush();
    expect(t.is(Status.Error)).toBe(true);
    expect((c.peek(c.compute((c) => c.error(t)))!.error as Error).message).toBe("Cycle detected");
  });

  test("a task that waits on itself in a step fails instead of loading forever", async () => {
    /** README §2: a wait that would never settle throws rather than stays loading; reading yourself is ILLEGAL_READ. */
    let t!: Task<void>;
    const r = c.root((r) => {
      t = r.task((cx) => {
        cx.suspend(tick(), () => cx.suspend(t, (v) => v));
      });
    });
    await flush();
    expect(t.is(Status.Loading)).toBe(false);
    expect(t.is(Status.Error)).toBe(true);
    c.dispose(r);
  });
});

describe("one wait at a time", () => {
  test("two suspends of the same loading task: the second throws SUSPEND_TWICE, and the first resolves", async () => {
    const g = deferred<number>();
    let runs = 0;
    const log: unknown[] = [];
    const r = c.root((r) => {
      const t = r.task((cx) => cx.suspend(g.promise, (v) => v));
      r.spawn((cx) => {
        runs++;
        cx.suspend(t, (v) => {
          log.push(v);
          cx.suspend([t, t], ([x, y]) => {
            log.push(x + y);
          });
        });
        try {
          cx.suspend(t, () => {});
        } catch (err) {
          log.push(err.message);
        }
      });
    });
    g.resolve(3);
    await flush();
    expect(log).toEqual(["Cannot call suspend() on a node that is already suspended", 3, 6]);
    expect(runs).toBe(1);
    c.dispose(r);
  });

  test("a callback suspend followed by another task suspend in the same sync task fn fails the run", async () => {
    /** README "Use one suspend per step ... A second suspend in the same fn or callback throws." */
    let t!: Task<number>;
    let threw = false;
    const r = c.root((r) => {
      const a = r.task(() => 1);
      const b = r.task(() => 2);
      t = r.task((cx) => {
        cx.suspend(a, (v) => v + 10);
        try {
          cx.suspend(b, (v) => v);
        } catch (err) {
          threw = true;
          throw err;
        }
        return 0;
      });
    });
    await flush();
    expect(threw).toBe(true);
    expect(t.is(Status.Error)).toBe(true);
    c.dispose(r);
  });

  test("a promise suspend followed by a task suspend in a sync task fn throws, as two task suspends do", async () => {
    const g = deferred();
    let t!: Task<number>;
    const r = c.root((r) => {
      const ok = r.task(() => 7);
      t = r.task((cx) => {
        cx.suspend(g.promise, () => {});
        return cx.suspend(ok, (v) => v + 1);
      });
    });
    g.resolve(1);
    await flush();
    expect(t.is(Status.Error)).toBe(true);
    c.dispose(r);
  });
});

describe("shields over suspends", () => {
  test("a shielded save whose request fails releases the shield: the waiting change re-runs it", async () => {
    /** README c.shield(true): it holds "until the activation ends: when the function returns or throws, when its promise settles". */
    const api = fakeApi();
    const draft = c.signal("v1");
    const log: string[] = [];
    const r = c.root((r) => {
      r.spawn((c) => {
        const v = c.get(draft);
        c.recover((e) => {
          log.push("failed " + v);
        });
        c.shield(true);
        c.suspend(api(v), () => {
          log.push("saved " + v);
        });
      });
    });
    c.set(draft, "v2");
    api.calls[0].reject(new Error("500"));
    await flush();
    expect(log).toEqual(["failed v1"]);
    expect(api.calls.length).toBe(2);
    api.calls[1].resolve();
    await flush();
    expect(log).toEqual(["failed v1", "saved v2"]);
    c.dispose(r);
  });

  test("a shielded save that waits on a task owned by the same root, with the root disposed, still gets the task's value", async () => {
    /** README c.shield(true): "Meanwhile, the disposed subtree is frozen ... The shielded activation keeps going"; the task it waits on settles. */
    const d = deferred();
    const log: string[] = [];
    const r = c.root((r) => {
      const token = r.task((c) => c.suspend(d.promise, (v) => v));
      r.spawn((c) => {
        c.shield(true);
        c.suspend(token, (tk) => {
          log.push("saved with " + tk);
        });
      });
    });
    c.dispose(r);
    d.resolve("tok");
    await flush();
    expect(log).toEqual(["saved with tok"]);
  });

  test("a shielded save waiting on a task that another root disposes is told, ends, and its pending change re-runs it", async () => {
    /** README Stale activation safety: "A shielded node ... is told"; c.shield(true) ends when its run fails. */
    let t!: Task<unknown>;
    const n = c.signal(1);
    const log: string[] = [];
    const holder = c.root((r) => {
      t = r.task((c) => c.suspend(new Promise(() => { }), (v) => v));
    });
    const r = c.root((r) => {
      r.spawn((c) => {
        const v = c.get(n);
        c.recover((e) => {
          log.push("recover " + v + " " + msg(e));
        });
        if (v === 1) {
          c.shield(true);
          c.suspend(t, () => {
            log.push("run " + v);
          });
          return;
        }
        log.push("run " + v);
      });
    });
    c.set(n, 2);
    c.dispose(holder);
    await flush();
    expect(log).toEqual(["recover 1 Awaited task was disposed", "run 2"]);
    c.dispose(r);
  });
});

describe("waiting on a task that is written", () => {
  test("a task waiting on a loading task settles with a plain write to it, and the late load is dropped", async () => {
    let res!: (value: number) => void;
    const r = c.task(() => new Promise<number>((x) => (res = x)), 0);
    const t = c.task((c) => c.suspend(r, (v) => v + 1));
    c.set(r, 5);
    await flush();
    expect(c.peek(t)).toBe(6);
    res(100);
    await flush();
    expect(c.peek(t)).toBe(6);
    expect(c.peek(r)).toBe(5);
  });

  test("a spawn waiting on a channel whose post fails gets the channel's error, and runs again once the channel is written", async () => {
    const r = c.channel(1);
    const d = deferred();
    const failed: string[] = [];
    const owner = c.root((c) => {
      c.recover((e) => {
        failed.push((e.error as Error).message);
      });
      c.post(r, (c) => {
        c.set(r, 2);
        return d.promise;
      });
    });
    const got: number[] = [];
    const errs: string[] = [];
    const sp = c.spawn((c) => {
      c.recover((e) => {
        errs.push((e.error as Error).message);
      });
      c.suspend(r, (v) => {
        got.push(v);
      });
    });
    expect(got).toEqual([]);
    d.reject(new Error("nope"));
    await flush();
    /** The failure is the channel's: the waiter gets it, the owner that posted does not. */
    expect(errs).toEqual(["nope"]);
    expect(got).toEqual([]);
    expect(failed).toEqual([]);
    c.set(r, 3);
    await flush();
    expect(got).toEqual([3]);
    expect(errs).toEqual(["nope"]);
    c.dispose(sp);
    c.dispose(owner);
  });

  test("a spawn waiting on a channel whose post fails gets the Defect in its onReject", async () => {
    const r = c.channel(1);
    const d = deferred();
    c.post(r, (c) => {
      c.set(r, 2);
      return d.promise;
    });
    const log: string[] = [];
    const sp = c.spawn((c) => {
      c.suspend(r, (v) => {
        log.push("got " + v);
      }, (e) => {
        log.push((e instanceof Defect) + " " + (e.error as Error).message);
      });
    });
    d.reject(new Error("nope"));
    await flush();
    expect(log).toEqual(["true nope"]);
    c.dispose(sp);
  });
});

describe("a lazy task whose dep changes while it loads", () => {
  /** U2 of break-it round 9: the run is dead once a dep changes, so its request is aborted then, not at the next read. */
  function fakeFetch(log: string[]) {
    return (key: unknown, signal: AbortSignal) => new Promise<never>((resolve, reject) => {
      log.push("req " + key);
      signal.addEventListener("abort", () => {
        log.push("abort " + key);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }

  test("aborts the request at once, drops its answer, and re-runs on the next read", async () => {
    const log: string[] = [];
    const fetch = fakeFetch(log);
    const id = c.signal(1);
    const rejected: unknown[] = [];
    const onRejection = (e: unknown) => rejected.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      const details = c.task(id, (v, c) => {
        c.cleanup(() => log.push("cleanup " + v + " aborted:" + c.controller().signal.aborted));
        c.suspend(fetch(v, c.controller().signal), (w) => w);
      });
      c.set(id, 2);
      expect(log).toEqual(["req 1", "abort 1"]);
      await new Promise((r) => setTimeout(r, 0));
      expect(details.is(Status.Loading)).toBe(true);
      c.peek(details);
      expect(log).toEqual(["req 1", "abort 1", "cleanup 1 aborted:true", "req 2"]);
      expect(rejected).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("a change that only reaches it through a compute that stays the same aborts nothing", () => {
    const log: string[] = [];
    const fetch = fakeFetch(log);
    const n = c.signal(1);
    const sign = c.compute((c) => c.get(n) > 0);
    c.task((c) => c.suspend(fetch(String(c.get(sign)), c.controller().signal), (w) => w));
    c.set(n, 2);
    expect(log).toEqual(["req true"]);
  });

  test("a task that is read keeps aborting through its re-run, as before", () => {
    const log: string[] = [];
    const fetch = fakeFetch(log);
    const id = c.signal(1);
    const details = c.task(id, (v, c) => c.suspend(fetch(v, c.controller().signal), (w) => w));
    c.effect((c) => { c.loading(details); });
    c.set(id, 2);
    expect(log).toEqual(["req 1", "abort 1", "req 2"]);
  });
});

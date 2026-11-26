import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { Defect } from "#anod-internal";

const tick = () => Promise.resolve();
/** suspend() adds one extra microtask layer; settle needs 2 ticks for
 *  non-async fns returning suspend promises, 3 for async fns. */
const settle = () => tick().then(tick).then(tick);
/** Runs n microtasks: enough for a chain of awaits to settle. */
const flush = async (n = 10) => {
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

/** A task in root r that waits on a promise the test settles. */
function gate(r, opts) {
  const d = deferred();
  const task = r.task((cx) => cx.suspend(d.promise), void 0, opts);
  return { task, resolve: d.resolve, reject: d.reject };
}

/** A fake fetch: each call is a deferred, kept in calls, aborted with its signal. */
function fakeApi() {
  const calls = [];
  const api = function (arg, signal) {
    const d = deferred();
    const call = { arg, signal, resolve: d.resolve, reject: d.reject, aborted: false };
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

/** The message of a Defect's error, or of an Error. */
function msg(err) {
  if (err === null || err === void 0) {
    return err;
  }
  const e = err.error !== void 0 ? err.error : err;
  return e instanceof Error ? e.message : e;
}

describe("async", () => {
  describe("promise", () => {
    test("is loading while the promise is pending", async () => {
      let resolve;
      const c1 = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });

      expect(c1.is(Status.Loading)).toBe(true);

      resolve(42);
      await settle();

      expect(c1.is(Status.Loading)).toBe(false);
    });

    test("returns seed value while loading", async () => {
      let resolve;
      const c1 = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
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
        return c.suspend(Promise.resolve(42));
      });

      expect(c1.is(Status.Loading)).toBe(true);
      await settle();

      expect(c.peek(c1)).toBe(42);
      expect(c1.is(Status.Loading)).toBe(false);
      expect(c1.is(Status.Error)).toBe(false);
    });

    test("sets error flag on rejection", async () => {
      const c1 = c.task((c) => {
        return c.suspend(Promise.reject(new Error("async error")));
      });

      await settle();

      expect(c1.is(Status.Error)).toBe(true);
      expect(c1.is(Status.Loading)).toBe(false);
    });

    test("get() returns error POJO after rejection", async () => {
      const c1 = c.task((c) => {
        return c.suspend(Promise.reject(new Error("async error")));
      });

      await settle();

      expect(c1.is(Status.Error)).toBe(true);
      expect(c.peek(c1).type).toBe(2);
      expect(c.peek(c1).error.message).toBe("async error");
    });

    test("clears error on subsequent successful resolution", async () => {
      const s1 = signal(true);
      const c1 = c.task((c) => {
        return c.get(s1)
          ? c.suspend(Promise.reject(new Error("fail")))
          : c.suspend(Promise.resolve(42));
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
        return c.suspend(Promise.resolve(42));
      });
      let received = void 0;

      c.effect((c) => {
        received = c.get(c1);
      });

      expect(received).toBeUndefined(); // seed while loading
      await settle();

      expect(received).toBe(42);
    });

    test("ignores stale promise when signal updates before it resolves", async () => {
      const resolvers = [];
      const s1 = signal(0);

      const c1 = c.task((c) => {
        const v = c.get(s1);
        return c.suspend(
          new Promise((r) => {
            resolvers[v] = r;
          })
        );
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

  describe("async iterator", () => {
    test("is loading before the first yield", () => {
      let resolver;
      const iter = {
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          return new Promise((r) => {
            resolver = r;
          });
        }
      };

      const c1 = c.task(() => {
        return iter;
      });

      expect(c1.is(Status.Loading)).toBe(true);
      expect(c.peek(c1)).toBeUndefined();

      // prevent unhandled-rejection noise from a never-resolved promise
      resolver({ done: true });
    });

    test("settles on each yielded value and notifies downstream", async () => {
      const resolvers = [];
      const iter = {
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          return new Promise((r) => resolvers.push(r));
        },
        return() {
          return Promise.resolve({ done: true });
        }
      };

      const c1 = c.task(() => {
        return iter;
      });
      const values = [];

      c.effect((c) => {
        const v = c.get(c1);
        if (!c1.is(Status.Loading)) {
          values.push(v);
        }
      });

      resolvers[0]({ value: 1, done: false });
      await tick();
      expect(values).toEqual([1]);

      resolvers[1]({ value: 2, done: false });
      await tick();
      expect(values).toEqual([1, 2]);

      resolvers[2]({ value: 3, done: false });
      await tick();
      expect(values).toEqual([1, 2, 3]);
    });

    test("is not loading after first yield", async () => {
      let resolver;
      const iter = {
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          return new Promise((r) => {
            resolver = r;
          });
        },
        return() {
          return Promise.resolve({ done: true });
        }
      };

      const c1 = c.task(() => {
        return iter;
      });

      expect(c1.is(Status.Loading)).toBe(true);

      resolver({ value: 42, done: false });
      await tick();

      expect(c1.is(Status.Loading)).toBe(false);
      expect(c.peek(c1)).toBe(42);
    });

    test("sets error flag when the iterator rejects", async () => {
      async function* failing() {
        throw new Error("iterator error");
      }

      const c1 = c.task(() => {
        return failing();
      });

      await tick();

      expect(c1.is(Status.Error)).toBe(true);
      expect(c.peek(c1).type).toBe(2);
      expect(c.peek(c1).error.message).toBe("iterator error");
    });

    test("calls return() on the stale iterator when it next yields", async () => {
      let resolveStale;
      let returnCalled = false;

      const staleIter = {
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          return new Promise((r) => {
            resolveStale = r;
          });
        },
        return() {
          returnCalled = true;
          return Promise.resolve({ value: void 0, done: true });
        }
      };

      const s1 = signal(true);
      const c1 = c.task((c) => {
        if (c.get(s1)) {
          return staleIter;
        }
        return (async function* () {
          yield 99;
        })();
      });

      c.set(s1, false);
      c.peek(c1);
      await tick();
      await tick();

      expect(c.peek(c1)).toBe(99);

      resolveStale({ value: 42, done: false });
      await tick();

      expect(returnCalled).toBe(true);
      expect(c.peek(c1)).toBe(99);
    });
  });

  /**
   * An iterable whose [Symbol.asyncIterator]() throws, as a locked
   * ReadableStream's does, fails the task, as a rejected next() would:
   * the run that returned it does not throw, and a read of the task does.
   */
  describe("an iterable whose [Symbol.asyncIterator]() throws", () => {
    test("fails the task", async () => {
      const s = signal(0);
      const seen = [];
      const t = c.task((cx) => (cx.get(s) === 0 ? 1 : {
        [Symbol.asyncIterator]() {
          throw new Error("boom");
        }
      }));
      c.effect((cx) => {
        try {
          seen.push(cx.get(t));
        } catch (e) {
          seen.push(e.error.message);
        }
      });
      c.set(s, 1);
      await settle();
      await settle();
      expect(t.is(Status.Loading)).toBe(false);
      expect(t.is(Status.Error)).toBe(true);
      /** The reader also runs when the task starts loading, keeping 1. */
      expect(seen).toEqual([1, 1, "boom"]);
    });
  });

  describe("context", () => {
    test("reads a signal before and after await", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      const c1 = c.task(async (c) => {
        let a = c.get(s1);
        await c.suspend(tick());
        let b = c.get(s2);
        return a + b;
      });
      await settle();
      expect(c.peek(c1)).toBe(11);
    });

    test("re-runs when a dep added post-await changes", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;
      const c1 = c.task(async (c) => {
        runs++;
        c.get(s1);
        await c.suspend(tick());
        return c.get(s2);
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
      const s1 = signal(true);
      const sA = signal("a");
      const sB = signal("b");
      let runs = 0;
      const c1 = c.task(async (c) => {
        runs++;
        let sel = c.get(s1);
        await c.suspend(tick());
        return sel ? c.get(sA) : c.get(sB);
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
      const s1 = signal(5);
      let runs = 0;
      const c1 = c.task(async (c) => {
        runs++;
        let sum = 0;
        for (let i = 0; i < 10; i++) {
          sum += c.get(s1);
        }
        await c.suspend(tick());
        return sum;
      });
      await settle();
      expect(c.peek(c1)).toBe(50);
      expect(runs).toBe(1);

      c.set(s1, 6);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(60);
      expect(runs).toBe(2);

      c1.dispose();
      const c2 = c.compute((c) => c.get(s1) + 1);
      expect(c.peek(c2)).toBe(7);
      c.set(s1, 7);
      expect(c.peek(c2)).toBe(8);
    });

    test("cross-compute pollution: same signal read twice across await is deduped", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      const c0 = c.compute((c) => c.get(s2) * 100);
      expect(c.peek(c0)).toBe(1000);

      let runs = 0;
      const c1 = c.task(async (c) => {
        runs++;
        c.get(s1);
        c.get(s2);
        await c.suspend(tick());
        return c.get(s2);
      });
      await settle();
      expect(c.peek(c1)).toBe(10);
      expect(runs).toBe(1);

      c.set(s2, 20);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(20);
      expect(runs).toBe(2);

      c1.dispose();
      const c2 = c.compute((c) => c.get(s2));
      expect(c.peek(c2)).toBe(20);
      c.set(s2, 21);
      expect(c.peek(c2)).toBe(21);
    });

    test("a captured context is the activation's, and ends when the task runs again", async () => {
      const s1 = signal(1);
      let captured;
      const c1 = c.task(async (c) => {
        if (captured === void 0) {
          captured = c;
        }
        await c.suspend(tick());
        return c.get(s1);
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
      const s1 = signal(5);
      const c1 = c.task(s1, async (val, c) => {
        return await c.suspend(Promise.resolve(val * 2));
      });
      await settle();
      expect(c.peek(c1)).toBe(10);

      c.set(s1, 6);
      c.peek(c1);
      await settle();
      expect(c.peek(c1)).toBe(12);
    });

    test("spawn with bound signal dependency", async () => {
      const s1 = signal(1);
      let observed = null;
      c.spawn(s1, async (val, c) => {
        observed = await c.suspend(Promise.resolve(val));
      });
      await settle();
      expect(observed).toBe(1);

      c.set(s1, 2);
      await settle();
      expect(observed).toBe(2);
    });

    test("dynamic spawn: reads signals across await in an effect", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let observed = null;
      c.spawn(async (c) => {
        let a = c.get(s1);
        await c.suspend(tick());
        let b = c.get(s2);
        observed = a + b;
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
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;
      const c1 = c.task(async (c) => {
        runs++;
        const v1 = c.get(s1);
        const v2 = c.get(s2);
        await c.suspend(tick());
        return v1 + v2;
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
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;
      const c1 = c.task(async (c) => {
        runs++;
        const v1 = c.get(s1);
        const v2 = v1 > 1 ? c.get(s2) : 0;
        await c.suspend(tick());
        return v1 + v2;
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
      const src = signal(0);
      const c1 = c.task(async (c) => {
        const v = c.get(src);
        c.equal(true);
        await c.suspend(tick());
        return v;
      });
      await settle();
      expect(c.peek(c1)).toBe(0);
    });

    test("STABLE on spawn()", async () => {
      const s1 = signal(1);
      const s2 = signal(100);
      const s3 = signal(1000);
      let runs = 0;
      let observed;
      /** The first run collects all deps (s1, s2). From run 2 on, the
       *  deps are frozen: s3 is read but not tracked. */
      c.spawn(async (c) => {
        runs++;
        const v1 = c.get(s1);
        const v2 = c.get(s2);
        if (v1 > 1) c.get(s3); // only read on run 2+
        await c.suspend(tick());
        observed = v1 + v2;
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
      const c1 = c.task(async (c) => {
        const val = await c.suspend(Promise.resolve(42));
        return val;
      });
      await settle();
      expect(c.peek(c1)).toBe(42);
    });

    test("never resumes when node is disposed", async () => {
      let continued = false;
      let resolve;
      const c1 = c.task(async (c) => {
        await c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
        continued = true;
        return 99;
      });

      c1.dispose();
      resolve(42);
      await settle();

      expect(continued).toBe(false);
    });

    test("never resumes when node re-runs (stale activation)", async () => {
      const s1 = signal(1);
      let firstContinued = false;
      let firstResolve;
      let runs = 0;

      const c1 = c.task(async (c) => {
        runs++;
        const v = c.get(s1);
        if (runs === 1) {
          await c.suspend(
            new Promise((r) => {
              firstResolve = r;
            })
          );
          firstContinued = true;
          return v;
        }
        return await c.suspend(Promise.resolve(v * 10));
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
      const c1 = c.task(async (c) => {
        return await c.suspend(Promise.reject(new Error("boom")));
      });
      await settle();

      expect(c1.is(Status.Error)).toBe(true);
      expect(c.peek(c1).type).toBe(2);
      expect(c.peek(c1).error.message).toBe("boom");
    });

    test("suspend works with bound task", async () => {
      const s1 = signal(5);
      const c1 = c.task(s1, async (val, c) => {
        const result = await c.suspend(Promise.resolve(val + 1));
        return result;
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
      c.spawn(async (c) => {
        observed = await c.suspend(Promise.resolve(42));
      });
      await settle();
      expect(observed).toBe(42);
    });
  });

  describe("controller", () => {
    test("returns an AbortController", async () => {
      const c1 = c.task(async (c) => {
        const ctrl = c.controller();
        expect(ctrl).toBeInstanceOf(AbortController);
        expect(ctrl.signal.aborted).toBe(false);
        return await c.suspend(Promise.resolve(42));
      });
      await settle();
      expect(c.peek(c1)).toBe(42);
    });

    test("controller is aborted on re-run", async () => {
      const s1 = signal(1);
      let captured = null;

      const c1 = c.task(async (c) => {
        const ctrl = c.controller();
        if (captured === null) {
          captured = ctrl;
        }
        const v = c.get(s1);
        return await c.suspend(Promise.resolve(v));
      });
      await settle();
      expect(c.peek(c1)).toBe(1);
      expect(captured.signal.aborted).toBe(false);

      c.set(s1, 2);
      c.peek(c1);
      /** The old controller should be aborted on re-run. */
      expect(captured.signal.aborted).toBe(true);

      await settle();
      expect(c.peek(c1)).toBe(2);
    });

    test("controller is aborted on dispose", async () => {
      let captured = null;

      const c1 = c.task(async (c) => {
        captured = c.controller();
        return await c.suspend(Promise.resolve(1));
      });
      await settle();
      expect(captured.signal.aborted).toBe(false);

      c1.dispose();
      expect(captured.signal.aborted).toBe(true);
    });

    test("controller works with spawn", async () => {
      const s1 = signal(1);
      let captured = null;

      c.spawn(async (c) => {
        const ctrl = c.controller();
        if (captured === null) {
          captured = ctrl;
        }
        c.get(s1);
        await c.suspend(tick());
      });
      await settle();
      expect(captured.signal.aborted).toBe(false);

      c.set(s1, 2);
      await settle();
      /** A re-run aborts the previous activation's controller even
       *  when that activation has completed, as for a compute (D1). */
      expect(captured.signal.aborted).toBe(true);
    });

    test("each run gets a fresh controller", async () => {
      const s1 = signal(1);
      let controllers = [];

      const c1 = c.task(async (c) => {
        controllers.push(c.controller());
        const v = c.get(s1);
        return await c.suspend(Promise.resolve(v));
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

  describe("defer", () => {
    test("reads value without subscribing during execution", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;
      let resolve;

      const c1 = c.task((c) => {
        runs++;
        const a = c.get(s1);
        const b = c.defer(s2);
        return c.suspend(new Promise((r) => { resolve = r; }));
      });
      expect(runs).toBe(1);

      /** s2 was deferred — changing it while loading should NOT
       *  cause a re-run because we haven't subscribed yet. */
      c.set(s2, 20);
      await tick();
      expect(runs).toBe(1);

      resolve(11);
      await settle();
      expect(c.peek(c1)).toBe(11);
    });

    test("re-runs after settle if deferred dep changed", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;
      let resolve;

      const c1 = c.task((c) => {
        runs++;
        const a = c.get(s1);
        const b = c.defer(s2);
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });

      expect(runs).toBe(1);
      c.set(s2, 20);
      await tick();
      expect(runs).toBe(1);

      resolve(11);
      await settle();
      expect(runs).toBe(2);
    });

    test("does not re-run if deferred dep unchanged at settle", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;

      const c1 = c.task((c) => {
        runs++;
        const a = c.get(s1);
        const b = c.defer(s2);
        return c.suspend(Promise.resolve(a + b));
      });
      await settle();
      expect(runs).toBe(1);

      c.set(s1, 2);
      c.peek(c1);
      await settle();
      expect(runs).toBe(2);
      expect(c.peek(c1)).toBe(12);
    });

    test("deferred deps are subscribed after settle", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let runs = 0;

      const c1 = c.task((c) => {
        runs++;
        const a = c.get(s1);
        const b = c.defer(s2);
        return c.suspend(Promise.resolve(a + b));
      });
      await settle();
      expect(runs).toBe(1);

      c.set(s2, 20);
      c.peek(c1);
      await settle();
      expect(runs).toBe(2);
      expect(c.peek(c1)).toBe(21);
    });

    test("defer works with spawn", async () => {
      const s1 = signal(1);
      const s2 = signal(10);
      let observed = null;
      let runs = 0;

      c.spawn(async (c) => {
        runs++;
        const a = c.get(s1);
        const b = c.defer(s2);
        observed = a + b;
        await c.suspend(tick());
      });
      await settle();
      expect(observed).toBe(11);
      expect(runs).toBe(1);

      c.set(s2, 20);
      await settle();
      expect(runs).toBe(2);
      expect(observed).toBe(21);
    });
  });

  describe("suspend task", () => {
    test("fast-path: spawn awaits a settled task", async () => {
      const taskA = c.task((c) => c.suspend(Promise.resolve(42)));
      await settle();
      expect(c.peek(taskA)).toBe(42);

      let observed = null;
      c.spawn(async (c) => {
        observed = await c.suspend(taskA);
      });
      await settle();
      expect(observed).toBe(42);
    });

    test("slow-path: spawn awaits a loading task", async () => {
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });
      expect(taskA.is(Status.Loading)).toBe(true);

      let observed = null;
      c.spawn(async (c) => {
        observed = await c.suspend(taskA);
      });
      await settle();
      expect(observed).toBe(null);

      resolve(99);
      await settle();
      expect(observed).toBe(99);
    });

    test("awaiter re-runs before task settles: waiter removed", async () => {
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });

      const s1 = signal(1);
      let observed = null;
      let runs = 0;
      c.spawn(async (c) => {
        runs++;
        const v = c.get(s1);
        if (runs === 1) {
          observed = await c.suspend(taskA);
        }
        await c.suspend(tick());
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

    test("after settle, awaiter reacts to future task changes", async () => {
      const s1 = signal(1);
      const taskA = c.task((c) => {
        return c.suspend(Promise.resolve(c.get(s1) * 10));
      });
      await settle();
      expect(c.peek(taskA)).toBe(10);

      let observed = null;
      let runs = 0;
      c.spawn(async (c) => {
        runs++;
        observed = await c.suspend(taskA);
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

    test("multiple awaiters on the same task", async () => {
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });

      let obs1 = null,
        obs2 = null;
      c.spawn(async (c) => {
        obs1 = await c.suspend(taskA);
      });
      c.spawn(async (c) => {
        obs2 = await c.suspend(taskA);
      });
      await settle();
      expect(obs1).toBe(null);
      expect(obs2).toBe(null);

      resolve(77);
      await settle();
      expect(obs1).toBe(77);
      expect(obs2).toBe(77);
    });

    test("task awaiting another task (chained)", async () => {
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });
      const taskB = c.task(async (c) => {
        const val = await c.suspend(taskA);
        return val * 2;
      });

      expect(taskB.is(Status.Loading)).toBe(true);

      resolve(5);
      await settle();
      expect(c.peek(taskA)).toBe(5);
      await settle();
      expect(c.peek(taskB)).toBe(10);
    });

    test("error propagation: task rejects, awaiter receives error", async () => {
      const taskA = c.task((c) => {
        return c.suspend(Promise.reject(new Error("fail")));
      });
      await settle();
      expect(taskA.is(Status.Error)).toBe(true);

      let caught = null;
      c.spawn(async (c) => {
        try {
          await c.suspend(taskA);
        } catch (e) {
          caught = e;
        }
        await c.suspend(tick());
      });
      await settle();
      expect(caught.type).toBe(2);
      expect(caught.error).toBeInstanceOf(Error);
      expect(caught.error.message).toBe("fail");
    });

    test("dispose awaiter while waiting: no crash", async () => {
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      });

      let observed = null;
      const r = root((r) => {
        r.spawn(async (c) => {
          observed = await c.suspend(taskA);
        });
      });
      await settle();
      expect(observed).toBe(null);

      r.dispose();
      resolve(42);
      await settle();
      expect(observed).toBe(null);
      expect(c.peek(taskA)).toBe(42);
    });
  });

  describe("loading suppresses downstream", () => {
    test("effect does not re-run when a task dependency changes while loading", async () => {
      let resolve1, resolve2;
      const s1 = signal(1);
      let taskRuns = 0;
      const c1 = c.task((c) => {
        taskRuns++;
        const v = c.get(s1);
        if (v === 1) {
          return c.suspend(
            new Promise((r) => {
              resolve1 = r;
            })
          );
        }
        return c.suspend(
          new Promise((r) => {
            resolve2 = r;
          })
        );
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
      let resolve;
      const s1 = signal(1);
      const c1 = c.task((c) => {
        const v = c.get(s1);
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
      }, 0);
      const c2 = c.compute((c) => c.get(c1) * 10);
      let runs = 0;
      let observed = void 0;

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
      let resolve;
      const s1 = signal(1);
      const s2 = signal(10);
      const c1 = c.task((c) => {
        const a = c.get(s1);
        const b = c.get(s2);
        return c.suspend(
          new Promise((r) => {
            resolve = r;
          })
        );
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
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(new Promise((r) => { resolve = r; }));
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
      const taskA = c.task((c) => c.suspend(Promise.resolve(10)));
      await settle();

      let result = null;
      c.effect((c) => {
        result = c.loading(taskA);
      });
      expect(result).toBe(false);
    });

    test("subscribes to the task: effect re-runs on settle", async () => {
      let resolve;
      const taskA = c.task((c) => {
        return c.suspend(new Promise((r) => { resolve = r; }));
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
      let resolveA, resolveB;
      const taskA = c.task((c) => c.suspend(new Promise((r) => { resolveA = r; })));
      const taskB = c.task((c) => c.suspend(new Promise((r) => { resolveB = r; })));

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
      const page = signal(1);
      const t = c.task(page, async (n, c) => {
        await c.suspend(Promise.resolve());
        return n;
      });
      await settle();
      const seen = [];
      c.effect((c) => {
        const n = c.get(t);
        seen.push(c.loading(t) ? `${n} loading` : `${n}`);
      });
      c.set(page, 2);
      await settle();
      expect(seen).toEqual(["1", "1 loading", "2"]);
    });

    test("an unbound task read only through c.loading() is seen loading again", async () => {
      const page = signal(1);
      const t = c.task(async (c) => {
        const n = c.get(page);
        await c.suspend(Promise.resolve());
        return n;
      });
      await settle();
      const seen = [];
      c.effect((c) => {
        seen.push(c.loading(t));
      });
      c.set(page, 2);
      await settle();
      expect(seen).toEqual([false, true, false]);
    });

    test("a callback suspend that loads again tells its readers", () => {
      const name = signal("a");
      let resolve;
      const t = c.task(name, (n, c) => {
        c.suspend((res) => { resolve = () => res(n); });
      });
      resolve();
      const seen = [];
      c.effect((c) => {
        seen.push(c.loading(t) ? "loading" : c.get(t));
      });
      c.set(name, "b");
      resolve();
      expect(seen).toEqual(["a", "loading", "b"]);
    });

    test("a settle to the same value still ends the loading", async () => {
      const page = signal(1);
      const t = c.task(page, async (_, c) => {
        await c.suspend(Promise.resolve());
        return "same";
      });
      await settle();
      const seen = [];
      c.effect((c) => {
        seen.push(c.loading(t));
      });
      c.set(page, 2);
      await settle();
      expect(seen).toEqual([false, true, false]);
    });

    test("a task that runs again while loading doesn't tell its readers twice", async () => {
      const page = signal(1);
      let resolve;
      const t = c.task(page, (n, c) => c.suspend(new Promise((r) => { resolve = () => r(n); })));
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
      const page = signal(1);
      let resolve;
      const t = c.task(page, (n, c) => c.suspend(new Promise((r) => { resolve = () => r(n); })));
      const seen = [];
      let runs = 0;
      c.spawn(async (c) => {
        runs++;
        seen.push(await c.suspend(t));
      });
      c.set(page, 2);
      expect(runs).toBe(1);
      resolve();
      await settle();
      expect(seen).toEqual([2]);
      expect(runs).toBe(1);
    });

    test("c.loading() with no argument: is anything read so far loading", async () => {
      const id = signal(1);
      const user = c.task(id, async (n, c) => {
        await c.suspend(Promise.resolve());
        return "user" + n;
      });
      const posts = c.task(id, async (n, c) => {
        await c.suspend(Promise.resolve());
        await c.suspend(Promise.resolve());
        return "posts" + n;
      });
      const seen = [];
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
      let resolve;
      const t = c.task((c) => c.suspend(new Promise((r) => { resolve = r; })));
      const seen = [];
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

    test("c.loading() counts a read through c.defer(), before and after an await", async () => {
      let resolve;
      const t = c.task((c) => c.suspend(new Promise((r) => { resolve = r; })));
      const seen = [];
      c.spawn(async (c) => {
        const before = c.loading();
        c.defer(t);
        seen.push(before, c.loading());
        await c.suspend(tick());
        seen.push(c.loading());
      });
      await settle();
      expect(seen).toEqual([false, true, true]);
      resolve(1);
      await settle();
      /** The deferred read subscribed when the run settled: t's settle re-runs it. */
      expect(seen).toEqual([false, true, true, false, false, false]);
    });

    test("c.loading() in a first run sees a loading dep that isn't the first read", async () => {
      const ready = signal("ready");
      let resolve;
      const t = c.task((c) => c.suspend(new Promise((r) => { resolve = r; })));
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
      const id = signal(1);
      const useTask = signal(true);
      const t = c.task(id, async (n, c) => {
        await c.suspend(Promise.resolve());
        return n;
      });
      await settle();
      const s = signal("plain");
      const seen = [];
      c.effect((c) => {
        c.get(c.get(useTask) ? t : s);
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
      const id = signal(1);
      const t = c.task(id, async (n, c) => {
        await c.suspend(Promise.resolve());
        return n;
      });
      await settle();
      const stable = [];
      const bound = [];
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

    test("c.loading() after an await sees the deps read since", async () => {
      let resolve;
      const t = c.task((c) => c.suspend(new Promise((r) => { resolve = r; })));
      let seen = null;
      c.spawn(async (c) => {
        await c.suspend(Promise.resolve());
        c.get(t);
        seen = c.loading();
      });
      await settle();
      expect(seen).toBe(true);
      resolve(1);
    });

    test("task stays pull-based when no promise waiters", async () => {
      const s1 = signal(1);
      let taskRuns = 0;

      const taskA = c.task((c) => {
        taskRuns++;
        return c.suspend(Promise.resolve(c.get(s1) * 10));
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
      const toggle = signal(false);
      const source = signal(1);
      let taskRuns = 0;

      const task1 = c.task((cx) => {
        taskRuns++;
        return cx.suspend(Promise.resolve(cx.get(source) * 10));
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
      c.spawn(async (cx) => {
        if (cx.get(toggle)) {
          observed = await cx.suspend(task1);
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
      const toggle = signal(true);
      const source = signal(1);
      let taskRuns = 0;

      const task1 = c.task((cx) => {
        taskRuns++;
        return cx.suspend(Promise.resolve(cx.get(source) * 10));
      }, 0);

      let observed = 0;
      c.spawn(async (cx) => {
        if (cx.get(toggle)) {
          observed = await cx.suspend(task1);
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
      const dep = signal("a");
      let fetches = 0;

      const task1 = c.task((cx) => {
        let val = cx.get(dep);
        fetches++;
        return cx.suspend(Promise.resolve(val));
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
    const s = signal(1);
    const t = c.task((c) => {
      const v = c.get(s);
      return v > 10 ? c.suspend(Promise.resolve(v)) : v * 2;
    }, 0, Mode.Eager);
    const seen = [];
    c.effect((c) => {
      seen.push(c.get(t));
    });
    expect(seen).toEqual([2]);
    c.set(s, 2);
    expect(c.peek(t)).toBe(4);
    expect(seen).toEqual([2, 4]);
  });

  test("an EAGER task that starts loading tells its c.loading() readers", async () => {
    const s = signal(1);
    const t = c.task((c) => {
      const v = c.get(s);
      return c.suspend(Promise.resolve(v));
    }, 0, Mode.Eager);
    await flush();
    const seen = [];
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
    const id = signal(1);
    let t;
    const r = root((r) => {
      t = r.task(id, async (i, c) => await c.suspend(api(i, c.controller().signal)), void 0, Mode.Eager);
    });
    c.set(id, 2);
    expect(api.calls.map((x) => x.arg)).toEqual([1, 2]);
    expect(api.calls[0].aborted).toBe(true);
    api.calls[1].resolve("two");
    await flush();
    let got = null;
    r.spawn(async (c) => {
      got = await c.suspend(t);
    });
    await flush();
    expect(got).toBe("two");
    r.dispose();
  });

  test("an EAGER task whose sync re-run returns an equal value does not run its reader", () => {
    const s = signal(1);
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

  test("an EAGER task with no readers starts its re-run when an awaited task re-settles", async () => {
    const s = signal(1);
    const src = c.task(s, async (v, c) => {
      await c.suspend(tick());
      return v;
    });
    const seen = [];
    const e = c.task(async (c) => {
      const v = await c.suspend(src);
      seen.push(v);
      return v;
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
    const mode = signal(0);
    const d = deferred();
    const t = c.task((c) => {
      if (c.get(mode) === 1) {
        return c.suspend(d.promise);
      }
      return 0;
    }, 0);
    const seen = [];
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

  test("a spawn awaiting a loading task resumes when the task's re-run returns a sync value", async () => {
    const mode = signal(1);
    const d = deferred();
    const t = c.task((c) => (c.get(mode) === 1 ? c.suspend(d.promise) : "sync"), 0);
    const seen = [];
    c.spawn(async (c) => {
      seen.push(await c.suspend(t));
    });
    c.set(mode, 0);
    expect(c.peek(t)).toBe("sync");
    expect(t.is(Status.Loading)).toBe(false);
    await flush();
    expect(seen).toEqual(["sync"]);
  });

  test("a callback waiter on a loading task runs when the task's re-run returns a sync value", () => {
    const mode = signal(1);
    const d = deferred();
    const t = c.task((c) => (c.get(mode) === 1 ? c.suspend(d.promise) : "sync"), 0);
    const seen = [];
    c.spawn((c) => {
      c.suspend(t, (v) => {
        seen.push(v);
      });
    });
    c.set(mode, 0);
    expect(seen).toEqual(["sync"]);
  });

  test("a task awaiting a loading task settles when the inner task's re-run returns a sync value", async () => {
    const mode = signal(1);
    const d = deferred();
    const t = c.task((c) => (c.get(mode) === 1 ? c.suspend(d.promise) : "sync"), 0);
    const u = c.task(async (c) => "u:" + (await c.suspend(t)), "");
    c.set(mode, 0);
    await flush();
    expect(u.is(Status.Loading)).toBe(false);
    expect(c.peek(u)).toBe("u:sync");
  });

  test("a loading task whose re-run throws synchronously rejects its awaiting spawn", async () => {
    const mode = signal(0);
    const d = deferred();
    const t = c.task((c) => {
      if (c.get(mode) === 1) {
        throw new Error("sync boom");
      }
      return c.suspend(d.promise);
    });
    const errs = [];
    const got = [];
    c.spawn(async (c) => {
      c.recover((e) => {
        errs.push(e.error.message);
        return true;
      });
      got.push(await c.suspend(t));
    });
    c.set(mode, 1);
    await flush();
    expect(got).toEqual([]);
    expect(errs).toEqual(["sync boom"]);
    expect(t.is(Status.Loading)).toBe(false);
    expect(t.is(Status.Error)).toBe(true);
  });

  test("a failed task that reloads and then re-runs to a sync value clears its error", async () => {
    const mode = signal(0);
    const t = c.task((c) => {
      const m = c.get(mode);
      if (m === 0) {
        throw new Error("first");
      }
      if (m === 1) {
        return c.suspend(new Promise(() => {}));
      }
      return "fine";
    });
    const seen = [];
    c.effect((c) => {
      seen.push([c.loading(t), c.error(t) ? c.error(t).error.message : null]);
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
    const s = signal(1);
    const a = c.task(() => "a");
    const d = deferred();
    const b = c.task((c) => c.suspend(d.promise));
    const t = c.task((c) => {
      c.get(s);
      return c.suspend(a, (av) => c.suspend(b, (bv) => av + bv));
    });
    const seen = [];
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
    const t = c.task((c) => c.suspend(d.promise), 0);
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
    let g;
    const r = root((r) => {
      const bad = r.task(() => {
        throw new Error("x");
      });
      g = gate(r);
      r.effect((cx) => {
        got = cx.loading([bad, g.task]);
      });
    });
    expect(got).toBe(true);
    r.dispose();
  });

  test("zero-arg c.loading() after a callback suspend on a loading task is false: the wait is not a read", () => {
    const d = deferred();
    const t = c.task((c) => c.suspend(d.promise));
    let before;
    c.spawn((c) => {
      c.suspend(t, () => {});
      before = c.loading();
    });
    expect(before).toBe(false);
  });

  test("c.loading(task) after an await subscribes: the spawn runs again when the task settles", async () => {
    /** README: "c.loading(sender) subscribes to a sender and returns true if it is loading." */
    const log = [];
    let g;
    const r = root((r) => {
      g = gate(r);
      r.spawn(async (cx) => {
        await cx.suspend(Promise.resolve());
        log.push(cx.loading(g.task) ? "loading" : "ready");
      });
    });
    await flush();
    expect(log).toEqual(["loading"]);
    g.resolve(1);
    await flush();
    expect(log).toEqual(["loading", "ready"]);
    r.dispose();
  });
});

describe("STABLE tasks over async first runs", () => {
  test("a STABLE task tracks a read made in a step callback on its first run", async () => {
    const s = signal(1);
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

  test("a STABLE task tracks a read in the step of a callback resolved synchronously", () => {
    const s = signal(1);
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
    const a = signal(1);
    const b = signal(10);
    const x = signal(0);
    const d = deferred();
    let runs = 0;
    const t = c.task(async (c) => {
      runs++;
      const v = c.get(a);
      if (v === 1) {
        c.get(x);
      }
      await c.suspend(v === 1 ? d.promise : tick());
      return v + c.get(b);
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

  test("a STABLE spawn whose first activation is a callback setup tracks a read made in the listener before resolve", () => {
    const s = signal(0);
    let fire;
    let runs = 0;
    const r = root((r) => {
      r.spawn(
        (cx) => {
          runs++;
          cx.suspend((res) => {
            fire = () => {
              cx.get(s);
              res();
            };
          });
        },
        Mode.Stable
      );
    });
    fire();
    c.set(s, 1);
    expect(runs).toBe(2);
    r.dispose();
  });

  test("a STABLE task does not start tracking a settled task it first awaits after an await on a later run", async () => {
    const s = signal(0);
    const other = signal(10);
    const t2 = c.compute((c) => c.get(other));
    let runs = 0;
    const t = c.task(
      async (c) => {
        runs++;
        const v = c.get(s);
        await c.suspend(tick());
        return v > 0 ? v + (await c.suspend(t2)) : v;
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
    const s = signal(0);
    const ctrls = [];
    c.spawn(async (c) => {
      c.get(s);
      ctrls.push(c.controller());
      await c.suspend(tick());
    });
    await flush();
    expect(ctrls[0].signal.aborted).toBe(false);
    c.set(s, 1);
    expect(ctrls[0].signal.aborted).toBe(true);
    expect(ctrls[1].signal.aborted).toBe(false);
  });

  test("c.controller() in a step callback is the fn's controller, and is aborted when the task re-runs", async () => {
    const s = signal(0);
    const ctrls = [];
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
    const s = signal(0);
    const pairs = [];
    const r = root((r) => {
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
    r.dispose();
  });

  test("an abort listener that writes a signal the task reads re-runs it once more, after the current run", async () => {
    const s = signal(0);
    const flag = signal(0);
    let runs = 0;
    const r = root((r) => {
      const t = r.task(async (cx) => {
        runs++;
        cx.get(s);
        cx.get(flag);
        const ctl = cx.controller();
        ctl.signal.addEventListener("abort", () => cx.set(flag, 1));
        return await cx.suspend(new Promise(() => {}));
      });
      r.effect((cx) => cx.get(t));
    });
    expect(runs).toBe(1);
    c.set(s, 1);
    await flush();
    /** Run 2 from s; its abort of run 1 wrote flag=1 -> run 3; run 3's abort of run 2 writes 1 again: no change. */
    expect(runs).toBe(3);
    r.dispose();
  });
});

describe("version across a run", () => {
  test("a setup-form task's c.version() is the same in the setup and in a resolve made later", async () => {
    const versions = [];
    let fire;
    const r = root((r) => {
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
    r.dispose();
  });

  test("a spawn disposed during a plain await sees its version change, so the README's stale check bails out", async () => {
    const d = deferred();
    let version = 0;
    let check = null;
    const app = root((c) => {
      c.spawn(async (c) => {
        version = c.version();
        await d.promise;
        check = c.version() !== version ? "stale" : "current";
      });
    });
    app.dispose();
    d.resolve();
    await flush();
    expect(check).toBe("stale");
  });

  test("a shielded spawn disposed during its run keeps its version until the run ends", async () => {
    const d = deferred();
    let version = 0;
    let check = null;
    const app = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        version = c.version();
        await c.suspend(d.promise);
        check = c.version() !== version ? "stale" : "current";
      });
    });
    app.dispose();
    d.resolve();
    await flush();
    expect(check).toBe("current");
  });
});

describe("c.defer() in async runs", () => {
  test("a deferred dep of an activation dropped by a re-run is not subscribed", async () => {
    const s = signal(0);
    const token = signal("a");
    const ds = [];
    let runs = 0;
    const t = c.task((c) => {
      runs++;
      const v = c.get(s);
      const tok = runs === 1 ? c.defer(token) : "none";
      const d = deferred();
      ds.push(d);
      return c.suspend(d.promise.then(() => v + tok));
    }, "");
    c.effect((c) => c.get(t));
    c.set(s, 1);
    ds[0].resolve();
    ds[1].resolve();
    await flush();
    expect(c.peek(t)).toBe("1none");
    const before = runs;
    c.set(token, "b");
    await flush();
    expect(runs).toBe(before);
  });

  test("a deferred dep read in a step callback is subscribed once the task settles", async () => {
    const s = signal(1);
    let n = 0;
    const t = c.task((c) => {
      n++;
      return c.suspend(Promise.resolve(10), (v) => v + c.defer(s));
    });
    c.effect((c) => {
      c.get(t);
    });
    await flush();
    expect(c.peek(t)).toBe(11);
    c.set(s, 2);
    await flush();
    expect(n).toBe(2);
    expect(c.peek(t)).toBe(12);
  });

  test("a deferred dep that is a loading task reads its old value and re-runs when it settled meanwhile", async () => {
    const d1 = deferred();
    const d2 = deferred();
    const src = c.task((c) => c.suspend(d1.promise), "old");
    let runs = 0;
    const t = c.task(async (c) => {
      runs++;
      const v = c.defer(src);
      await c.suspend(d2.promise);
      return v;
    });
    d1.resolve("new");
    await flush();
    d2.resolve();
    await flush();
    const reader = c.effect((c) => {
      c.get(t);
    });
    await flush();
    expect(runs).toBe(2);
    expect(t.is(Status.Loading)).toBe(false);
    expect(c.peek(t)).toBe("new");
    reader.dispose();
  });

  test("c.defer() of a disposed task in an async task fails it, as c.get() does", async () => {
    const src = c.task(() => 1);
    src.dispose();
    const t = c.task(async (c) => c.defer(src));
    await flush();
    expect(t.is(Status.Error)).toBe(true);
  });

  test("a reader sees a task start loading again when its deferred dep changed during the fetch", async () => {
    const tok = signal("a");
    const ds = [];
    const t = c.task(async (c) => {
      const v = c.defer(tok);
      const d = deferred();
      ds.push(d);
      await c.suspend(d.promise);
      return v;
    });
    const seen = [];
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

  test("a task with a changed deferred dep, disposed by a reader during its settle, is not run again", async () => {
    /** README Stale activation safety: a disposed node never runs again; c.defer(): "If it changed during the fetch, the task re-runs" (once). */
    const s = signal(1);
    const d = deferred();
    let t;
    const r = root((r) => {
      t = r.task(async (cx) => {
        cx.defer(s);
        return cx.suspend(d.promise);
      });
      r.effect((cx) => {
        if (cx.get(t) === "done") {
          t.dispose();
        }
      });
    });
    c.set(s, 2);
    d.resolve("done");
    await flush();
    expect(t.is(Status.Disposed)).toBe(true);
    expect(t.is(Status.Error)).toBe(false);
    r.dispose();
  });

  test("a deferred dep that is written back to its read value during the fetch does not re-run the task", async () => {
    /** README c.defer(): it re-runs only "If it changed during the fetch". */
    const s = signal(1);
    const d = deferred();
    let runs = 0;
    const r = root((r) => {
      const t = r.task(async (cx) => {
        runs++;
        cx.defer(s);
        return cx.suspend(d.promise);
      });
      r.effect((cx) => cx.get(t));
    });
    c.set(s, 2);
    c.set(s, 1);
    d.resolve("x");
    await flush();
    expect(runs).toBe(1);
    r.dispose();
  });

  test("a deferred dep of a task that failed is still subscribed: a fix to it retries the task", async () => {
    /** README c.defer(): the dep "is registered at settle time"; a failed settle ends the activation too (src EffectProto._settle "failed or not"). */
    const token = signal("bad");
    const log = [];
    const r = root((r) => {
      const data = r.task(async (c) => {
        const tk = c.defer(token);
        await c.suspend(Promise.resolve());
        if (tk === "bad") {
          throw new Error("401");
        }
        return "ok";
      });
      r.effect((c) => {
        if (c.loading(data)) {
          return;
        }
        const e = c.error(data);
        log.push(e ? "err" : c.get(data));
      });
    });
    await flush();
    c.set(token, "good");
    await flush();
    expect(log).toEqual(["err", "ok"]);
    r.dispose();
  });
});

describe("awaiting a task", () => {
  test("a spawn awaiting a reloaded task is resumed even when the task settles to an equal value", async () => {
    /** README Task: "They run again when it settles, even to an equal value." */
    const s = signal(0);
    const ds = [deferred(), deferred()];
    const log = [];
    const r = root((r) => {
      const t = r.task(async (cx) => cx.suspend(ds[cx.get(s)].promise));
      r.spawn(async (cx) => {
        log.push(await cx.suspend(t));
      });
    });
    ds[0].resolve("same");
    await flush();
    c.set(s, 1);
    ds[1].resolve("same");
    await flush();
    expect(log).toEqual(["same", "same"]);
    r.dispose();
  });

  test("a task that goes back to loading between its settle and the spawn's resume: the spawn waits for the new value", async () => {
    /** README 2. Await: "a run that re-runs or is disposed before the await resumes never resumes"; README Task: readers run when the task starts loading again. */
    const id = signal(1);
    const reqs = [];
    const got = [];
    const r = root((r) => {
      const t = r.task(id, async (i, c) => {
        const d = deferred();
        reqs.push(d);
        return await c.suspend(d.promise);
      });
      r.spawn(async (c) => {
        got.push(await c.suspend(t));
      });
    });
    reqs[0].resolve("one");
    /** The task settles a few microtasks after resolve; change id right after that, before the spawn's await resumes. */
    await tick();
    await tick();
    await tick();
    c.set(id, 2);
    await flush();
    reqs[1].resolve("two");
    await flush();
    expect(got[got.length - 1]).toBe("two");
    expect(got.filter((x) => x === "two").length).toBe(1);
    r.dispose();
  });

  test("a spawn that awaits one task then another re-runs when the first reloads while it waits on the second", async () => {
    /** README Task: the spawn subscribed to the first at its settle; its reload re-runs the spawn, and the old run is dropped. */
    const id = signal(1);
    const reqsA = [];
    const b = deferred();
    const log = [];
    const r = root((r) => {
      const ta = r.task(id, async (i, c) => {
        const d = deferred();
        reqsA.push(d);
        return await c.suspend(d.promise);
      });
      const tb = r.task(async (c) => await c.suspend(b.promise));
      r.spawn(async (c) => {
        const x = await c.suspend(ta);
        const y = await c.suspend(tb);
        log.push(x + y);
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
    r.dispose();
  });

  test("a spawn awaiting a stale settled lazy task waits for its new run instead of taking the old value", async () => {
    const id = signal(1);
    const t = c.task(async (c) => {
      const v = c.get(id);
      await c.suspend(tick());
      return "v" + v;
    });
    await flush();
    expect(c.peek(t)).toBe("v1");
    c.set(id, 2);
    const got = [];
    c.spawn(async (c) => {
      got.push(await c.suspend(t));
    });
    await flush();
    expect(got).toEqual(["v2"]);
  });

  test("a reader that is both a sub and a waiter of a task runs once per reload start and once per settle", async () => {
    const id = signal(1);
    const ds = [];
    const t = c.task((c) => {
      c.get(id);
      const d = deferred();
      ds.push(d);
      return c.suspend(d.promise);
    });
    let runs = 0;
    const got = [];
    c.spawn(async (c) => {
      runs++;
      got.push(await c.suspend(t));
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

  test("a spawn awaiting its own child task gets its value, and re-running disposes the child without rejecting the new run", async () => {
    const s = signal(0);
    const log = [];
    c.spawn(async (c) => {
      c.recover((e) => {
        log.push("recover " + e.error.message);
      });
      const v = c.get(s);
      const child = c.task(async (c) => {
        await c.suspend(tick());
        return v * 10;
      });
      log.push(await c.suspend(child));
    });
    await flush();
    c.set(s, 1);
    await flush();
    expect(log).toEqual([0, 10]);
  });

  test("a waiting spawn disposed by a reader of the task it awaits never resumes", async () => {
    const g = deferred();
    const log = [];
    const show = signal(true);
    const r = root((r) => {
      const t = r.task(async (cx) => await cx.suspend(g.promise));
      r.effect((cx) => {
        if (cx.get(show)) {
          cx.spawn(async (c2) => {
            log.push("got " + (await c2.suspend(t)));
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
    expect(log).toEqual([]);
    r.dispose();
  });

  test("a spawn awaiting a failed task without catching goes to its c.recover(), and recovers when the task succeeds", async () => {
    /** README c.recover(): a rejected promise is a panic; README Spawn: re-runs when dependencies change (the task it awaited). */
    const id = signal(1);
    const reqs = [];
    const log = [];
    const r = root((r) => {
      const t = r.task(id, async (i, c) => {
        const d = deferred();
        reqs.push(d);
        return await c.suspend(d.promise);
      });
      r.spawn(async (c) => {
        c.recover((err) => {
          log.push("recover:" + msg(err));
        });
        log.push("ok:" + (await c.suspend(t)));
      });
    });
    reqs[0].reject(new Error("bad"));
    await flush();
    c.set(id, 2);
    reqs[1].resolve("good");
    await flush();
    expect(log).toEqual(["recover:bad", "ok:good"]);
    r.dispose();
  });

  test("a change in the middle of a three-deep chain still in flight lands only the final value", async () => {
    /** README Task: "The old promise is discarded if still pending. When the new result arrives, the spawn re-runs." */
    const id = signal(1);
    const reqs = [];
    const rendered = [];
    const r = root((r) => {
      const a = r.task(id, async (i, c) => {
        const d = deferred();
        reqs.push([i, d]);
        return await c.suspend(d.promise);
      });
      const b = r.task(async (c) => "b(" + (await c.suspend(a)) + ")");
      const cc = r.task(async (c) => "c(" + (await c.suspend(b)) + ")");
      r.spawn(async (c) => {
        rendered.push(await c.suspend(cc));
      });
    });
    c.set(id, 2);
    reqs[0][1].resolve("one");
    await flush(20);
    expect(rendered).toEqual([]);
    reqs[1][1].resolve("two");
    await flush(20);
    expect(rendered).toEqual(["c(b(two))"]);
    r.dispose();
  });
});

describe("await cycles", () => {
  test("two tasks awaiting each other fail with a Cycle detected PANIC instead of staying loading", async () => {
    const go = signal(false);
    let b;
    const a = c.task(async (c) => {
      if (c.get(go)) {
        return await c.suspend(b);
      }
      await c.suspend(tick());
      return 1;
    }, 0);
    b = c.task(async (c) => {
      await c.suspend(tick());
      return await c.suspend(a);
    }, 0);
    await flush();
    c.set(go, true);
    c.peek(a);
    await flush(20);
    expect(a.is(Status.Loading) || b.is(Status.Loading)).toBe(false);
    const errs = [a, b].filter((t) => t.is(Status.Error)).map((t) => String(c.peek(t).error.message));
    expect(errs.some((m) => m.includes("Cycle detected"))).toBe(true);
  });

  test("a three-task await cycle fails with Cycle detected instead of staying loading", async () => {
    const gate = deferred();
    let a, b, cc;
    const go = signal(false);
    a = c.task(async (c) => {
      if (!c.get(go)) return 0;
      await c.suspend(gate.promise);
      return await c.suspend(b);
    });
    b = c.task(async (c) => {
      if (!c.get(go)) return 0;
      await c.suspend(gate.promise);
      return await c.suspend(cc);
    });
    cc = c.task(async (c) => {
      if (!c.get(go)) return 0;
      await c.suspend(gate.promise);
      await tick();
      await tick();
      return await c.suspend(a);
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
      return e && e.error.message;
    }))).toBe("Cycle detected");
  });

  test("awaiting a task that once awaited you, but has settled, is not a cycle", async () => {
    const da = deferred();
    const s = signal(0);
    const a = c.task((c) => c.suspend(da.promise));
    const b = c.task(async (c) => {
      return (await c.suspend(a)) + 1;
    });
    da.resolve(1);
    await flush();
    expect(c.peek(b)).toBe(2);
    /** Now a awaits b, which has settled. */
    const x = c.task(async (c) => {
      c.get(s);
      return await c.suspend(b);
    });
    await flush();
    expect(c.peek(x)).toBe(2);
    expect(x.is(Status.Error)).toBe(false);
  });

  test("a cycle closed in a later step fails both tasks, and they recover once it is broken", async () => {
    const link = signal(true);
    let b;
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

  test("a task awaiting a spawn that waits on it fails with Cycle detected", async () => {
    const d = deferred();
    const s = signal(0);
    let sp;
    const t = c.task(s, async (v, c) => {
      if (v === 1) {
        return await c.suspend(sp);
      }
      return await c.suspend(d.promise);
    });
    sp = c.spawn(async (c) => {
      c.recover(() => {});
      await c.suspend(t);
    });
    c.set(s, 1);
    c.peek(t);
    await flush();
    expect(t.is(Status.Error)).toBe(true);
    expect(c.peek(c.compute((c) => c.error(t))).error.message).toBe("Cycle detected");
  });

  test("a task that awaits itself after an await fails instead of loading forever", async () => {
    /** README §2: an await that would never settle throws rather than stays loading; reading yourself is ILLEGAL_READ. */
    let t;
    const r = root((r) => {
      t = r.task(async (cx) => {
        await tick();
        return cx.suspend(t);
      });
    });
    await flush();
    expect(t.is(Status.Loading)).toBe(false);
    expect(t.is(Status.Error)).toBe(true);
    r.dispose();
  });
});

describe("one wait at a time", () => {
  test("two suspends of the same loading task: the second throws SUSPEND_TWICE, and the first resolves", async () => {
    const g = deferred();
    let runs = 0;
    const log = [];
    const r = root((r) => {
      const t = r.task(async (cx) => await cx.suspend(g.promise));
      r.spawn(async (cx) => {
        runs++;
        const p = cx.suspend(t);
        try {
          cx.suspend(t);
        } catch (err) {
          log.push(err.message);
        }
        log.push(await p);
        const [x, y] = await cx.suspend([t, t]);
        log.push(x + y);
      });
    });
    g.resolve(3);
    await flush();
    expect(log).toEqual(["Cannot call suspend() on a node that is already suspended", 3, 6]);
    expect(runs).toBe(1);
    r.dispose();
  });

  test("a callback suspend followed by a task await in the same sync task fn fails the run", async () => {
    /** README "Use one suspend per step ... A second suspend in the same fn or callback throws." */
    let t;
    let threw = false;
    const r = root((r) => {
      const a = r.task(() => 1);
      const b = r.task(() => 2);
      t = r.task((cx) => {
        cx.suspend(a, (v) => v + 10);
        try {
          cx.suspend(b);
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
    r.dispose();
  });

  test("a promise suspend followed by a callback suspend in a sync task fn throws, as a task await does", async () => {
    const g = deferred();
    let t;
    const r = root((r) => {
      const ok = r.task(() => 7);
      t = r.task((cx) => {
        cx.suspend(g.promise).then(() => {});
        return cx.suspend(ok, (v) => v + 1);
      });
    });
    g.resolve(1);
    await flush();
    expect(t.is(Status.Error)).toBe(true);
    r.dispose();
  });
});

describe("shields over awaits", () => {
  test("a shielded save whose request fails releases the shield: the waiting change re-runs it", async () => {
    /** README c.shield(): it holds "until the activation ends: when the function returns or throws, when its promise settles". */
    const api = fakeApi();
    const draft = signal("v1");
    const log = [];
    const r = root((r) => {
      r.spawn(async (c) => {
        const v = c.get(draft);
        c.recover((e) => {
          log.push("failed " + v);
        });
        c.shield();
        await c.suspend(api(v));
        log.push("saved " + v);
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
    r.dispose();
  });

  test("a shielded save that awaits a task owned by the same root, with the root disposed, still gets the task's value", async () => {
    /** README c.shield(): "Meanwhile, the disposed subtree is frozen ... The shielded activation keeps going"; the task it awaits settles. */
    const d = deferred();
    const log = [];
    const r = root((r) => {
      const token = r.task(async (c) => await c.suspend(d.promise));
      r.spawn(async (c) => {
        c.shield();
        const tk = await c.suspend(token);
        log.push("saved with " + tk);
      });
    });
    r.dispose();
    d.resolve("tok");
    await flush();
    expect(log).toEqual(["saved with tok"]);
  });

  test("a shielded save waiting on a task that another root disposes is told, ends, and its pending change re-runs it", async () => {
    /** README Stale activation safety: "A shielded node ... is told"; c.shield() ends when its run fails. */
    let t;
    const n = signal(1);
    const log = [];
    const holder = root((r) => {
      t = r.task(async (c) => await c.suspend(new Promise(() => { })));
    });
    const r = root((r) => {
      r.spawn(async (c) => {
        const v = c.get(n);
        c.recover((e) => {
          log.push("recover " + v + " " + msg(e));
        });
        if (v === 1) {
          c.shield();
          await c.suspend(t);
        }
        log.push("run " + v);
      });
    });
    c.set(n, 2);
    holder.dispose();
    await flush();
    expect(log).toEqual(["recover 1 Awaited task was disposed", "run 2"]);
    r.dispose();
  });
});

describe("awaiting a task that is written", () => {
  test("a task awaiting a loading task settles with a plain write to it, and the late load is dropped", async () => {
    let res;
    const r = c.task(() => new Promise((x) => (res = x)), 0);
    const t = c.task(async (c) => (await c.suspend(r)) + 1);
    c.set(r, 5);
    await flush();
    expect(c.peek(t)).toBe(6);
    res(100);
    await flush();
    expect(c.peek(t)).toBe(6);
    expect(c.peek(r)).toBe(5);
  });

  test("a spawn awaiting a task whose post fails resumes with the value the task had", async () => {
    const r = c.task(() => 1);
    const d = deferred();
    const failed = [];
    const owner = root((c) => {
      c.recover((e) => {
        failed.push(e.error.message);
      });
      c.post(async (c) => {
        c.set(r, 2);
        await d.promise;
      });
    });
    const got = [];
    const errs = [];
    c.spawn(async (c) => {
      c.recover((e) => {
        errs.push(e);
      });
      got.push(await c.suspend(r));
    });
    expect(got).toEqual([]);
    d.reject(new Error("nope"));
    await flush();
    expect(errs).toEqual([]);
    expect(got).toEqual([1]);
    expect(failed).toEqual(["nope"]);
    owner.dispose();
  });
});

describe("a lazy task whose dep changes while it loads", () => {
  /** U2 of break-it round 9: the run is dead once a dep changes, so its request is aborted then, not at the next read. */
  function fakeFetch(log) {
    return (key, signal) => new Promise((resolve, reject) => {
      log.push("req " + key);
      signal.addEventListener("abort", () => {
        log.push("abort " + key);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }

  test("aborts the request at once, drops its answer, and re-runs on the next read", async () => {
    const log = [];
    const fetch = fakeFetch(log);
    const id = signal(1);
    const rejected = [];
    const onRejection = (e) => rejected.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      const details = c.task(id, async (v, c) => {
        c.cleanup(() => log.push("cleanup " + v + " aborted:" + c.controller().signal.aborted));
        return await c.suspend(fetch(v, c.controller().signal));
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
    const log = [];
    const fetch = fakeFetch(log);
    const n = signal(1);
    const sign = c.compute((c) => c.get(n) > 0);
    c.task(async (c) => await c.suspend(fetch(String(c.get(sign)), c.controller().signal)));
    c.set(n, 2);
    expect(log).toEqual(["req true"]);
  });

  test("a task that is read keeps aborting through its re-run, as before", () => {
    const log = [];
    const fetch = fakeFetch(log);
    const id = signal(1);
    const details = c.task(id, async (v, c) => await c.suspend(fetch(v, c.controller().signal)));
    c.effect((c) => { c.loading(details); });
    c.set(id, 2);
    expect(log).toEqual(["req 1", "abort 1", "req 2"]);
  });
});

import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * c.shield() without `true`: a soft shield. From the call on, while the
 * run loads, a change does not end it: the run settles, failed or not,
 * and runs again once after. Its disposal does not wait, nor does an
 * owner that runs again.
 */

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A task over `s` that loads one deferred per run, shielded softly. */
function shieldedTask(s, log) {
  const loads = [];
  const t = c.task(async (cx) => {
    const v = cx.get(s);
    cx.shield();
    const d = deferred();
    loads.push(d);
    cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
    const res = await cx.suspend(d.promise);
    log.push("done " + v);
    return res + v;
  });
  return { t, loads };
}

describe("a soft-shielded task", () => {
  test("a change during its load does not abort it: it settles, then runs once more", async () => {
    const s = signal(1);
    const log = [];
    const { t, loads } = shieldedTask(s, log);
    const seen = [];
    const r = root((r) => {
      r.effect((cx) => {
        seen.push(cx.loading(t) ? "loading" : cx.get(t));
      });
    });
    c.set(s, 2);
    c.set(s, 3);
    expect(loads.length).toBe(1);
    loads[0].resolve("a");
    await settle();
    expect(loads.length).toBe(2);
    loads[1].resolve("b");
    await settle();
    expect(log).toEqual(["done 1", "abort 1", "done 3"]);
    expect(seen).toEqual(["loading", "a1", "loading", "b3"]);
    c.dispose(r);
  });

  test("a change before the shield ends the run as usual: the shield holds from the call on", async () => {
    const s = signal(1);
    const log = [];
    const gates = [];
    const loads = [];
    const t = c.task(async (cx) => {
      const v = cx.get(s);
      cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
      const g = deferred();
      gates.push(g);
      await cx.suspend(g.promise);
      cx.shield();
      const d = deferred();
      loads.push(d);
      return (await cx.suspend(d.promise)) + v;
    });
    const r = root((r) => {
      r.effect((cx) => { cx.get(t); });
    });
    c.set(s, 2);
    expect(log).toEqual(["abort 1"]);
    expect(gates.length).toBe(2);
    gates[1].resolve();
    await settle();
    c.set(s, 3);
    expect(log).toEqual(["abort 1"]);
    loads[0].resolve("x");
    await settle();
    expect(gates.length).toBe(3);
    expect(c.peek(t)).toBe("x2");
    gates[2].resolve();
    await settle();
    loads[1].resolve("y");
    await settle();
    expect(c.peek(t)).toBe("y3");
    c.dispose(r);
  });

  test("with no change while it loads, it does not run again", async () => {
    const s = signal(1);
    const log = [];
    const { t, loads } = shieldedTask(s, log);
    const r = root((r) => {
      r.effect((cx) => { cx.get(t); });
    });
    loads[0].resolve("a");
    await settle();
    expect(loads.length).toBe(1);
    expect(c.peek(t)).toBe("a1");
    c.set(s, 2);
    expect(loads.length).toBe(2);
    c.dispose(r);
  });

  test("a lazy task that nothing reads is not aborted by a change: it settles and runs again", async () => {
    const s = signal(1);
    const log = [];
    const { t, loads } = shieldedTask(s, log);
    c.peek(t);
    c.set(s, 2);
    expect(log).toEqual([]);
    loads[0].resolve("a");
    await settle();
    expect(log).toEqual(["done 1", "abort 1"]);
    expect(loads.length).toBe(2);
    loads[1].resolve("b");
    await settle();
    expect(c.peek(t)).toBe("b2");
  });

  test("a waiter is handed the result that landed; the re-run follows", async () => {
    const s = signal(1);
    const log = [];
    const { t, loads } = shieldedTask(s, log);
    const got = [];
    const r = root((r) => {
      r.spawn((cx) => {
        cx.suspend(t, (v) => { got.push(v); });
      });
    });
    c.set(s, 2);
    loads[0].resolve("a");
    await settle();
    expect(got).toEqual(["a1"]);
    expect(t.is(Status.Loading)).toBe(true);
    loads[1].resolve("b");
    await settle();
    expect(got).toEqual(["a1", "b2"]);
    c.dispose(r);
  });

  test("an await of it from a spawn that reads it is dropped by the re-run: the spawn runs again on the new result", async () => {
    const s = signal(1);
    const log = [];
    const { t, loads } = shieldedTask(s, log);
    const got = [];
    const r = root((r) => {
      r.spawn(async (cx) => {
        got.push(await cx.suspend(t));
      });
    });
    c.set(s, 2);
    loads[0].resolve("a");
    await settle();
    loads[1].resolve("b");
    await settle();
    /** The await resumed the spawn, which the task's re-run, a change
     *  of what it awaited, ran again before its continuation. */
    expect(got).toEqual(["b2"]);
    c.dispose(r);
  });

  test("an owner that runs again disposes it at once: its request is aborted, and its answer dropped", async () => {
    const route = signal("a");
    const log = [];
    const loads = [];
    let t;
    const r = root((r) => {
      r.effect((cx) => {
        const at = cx.get(route);
        t = cx.task(async (cx) => {
          cx.shield();
          cx.controller().signal.addEventListener("abort", () => log.push("abort " + at));
          cx.cleanup(() => log.push("cleanup " + at));
          const d = deferred();
          loads.push(d);
          return await cx.suspend(d.promise);
        });
      });
    });
    const first = t;
    c.set(route, "b");
    expect(log).toEqual(["abort a", "cleanup a"]);
    expect(first.is(Status.Disposed)).toBe(true);
    loads[0].resolve("late");
    await settle();
    expect(first.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });
});

describe("a soft-shielded spawn", () => {
  test("a change during its run does not end it: it completes, then runs once more", async () => {
    const s = signal(1);
    const log = [];
    const loads = [];
    const r = root((r) => {
      r.spawn(async (cx) => {
        const v = cx.get(s);
        cx.shield();
        cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
        const d = deferred();
        loads.push(d);
        await cx.suspend(d.promise);
        log.push("done " + v);
      });
    });
    c.set(s, 2);
    c.set(s, 3);
    expect(loads.length).toBe(1);
    loads[0].resolve();
    await settle();
    expect(log).toEqual(["done 1", "abort 1"]);
    loads[1].resolve();
    await settle();
    expect(log).toEqual(["done 1", "abort 1", "done 3"]);
    c.dispose(r);
  });

  test("its disposal does not wait: the run is aborted and never resumes", async () => {
    const log = [];
    const d = deferred();
    let sp;
    const r = root((r) => {
      sp = r.spawn(async (cx) => {
        cx.shield();
        cx.controller().signal.addEventListener("abort", () => log.push("abort"));
        cx.cleanup(() => log.push("cleanup"));
        await cx.suspend(d.promise);
        log.push("resumed");
      });
    });
    c.dispose(r);
    expect(log).toEqual(["abort", "cleanup"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    d.resolve();
    await settle();
    expect(log).toEqual(["abort", "cleanup"]);
  });

  test("an unhandled failure disposes it, and the held re-run is dropped", async () => {
    const s = signal(1);
    const runs = [];
    const d = deferred();
    let sp;
    const errors = [];
    const r = root((r) => {
      r.recover((err) => { errors.push(err.error); });
      sp = r.spawn(async (cx) => {
        runs.push(cx.get(s));
        cx.shield();
        await cx.suspend(d.promise);
        throw "boom";
      });
    });
    c.set(s, 2);
    d.resolve();
    await settle();
    expect(errors).toEqual(["boom"]);
    expect(runs).toEqual([1]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });

  test("a soft shield of a run that ends without loading holds nothing back", () => {
    const s = signal(1);
    const runs = [];
    const r = root((r) => {
      r.spawn((cx) => {
        runs.push(cx.get(s));
        cx.shield();
      });
    });
    c.set(s, 2);
    c.set(s, 3);
    expect(runs).toEqual([1, 2, 3]);
    c.dispose(r);
  });

  test("c.shield(true) after c.shield() makes it a shield: the owner's disposal waits for the run", async () => {
    const log = [];
    const d = deferred();
    const r = root((r) => {
      r.cleanup(() => log.push("root cleanup"));
      r.spawn(async (cx) => {
        cx.shield();
        cx.shield(true);
        await cx.suspend(d.promise);
        log.push("done");
      });
    });
    c.dispose(r);
    expect(log).toEqual([]);
    d.resolve();
    await settle();
    expect(log).toEqual(["done", "root cleanup"]);
  });

  test("a sync effect's c.shield() holds nothing, and c.shield(true) still locks its run", () => {
    const s = signal(1);
    const runs = [];
    const r = root((r) => {
      r.effect((cx) => {
        runs.push(cx.get(s));
        cx.shield();
      });
    });
    c.set(s, 2);
    expect(runs).toEqual([1, 2]);
    c.dispose(r);
  });
});

describe("a soft shield outside a held step", () => {
  test("a task that returns its promise without awaiting it settles stale, then runs once more", async () => {
    const s = signal(1);
    const loads = [];
    const t = c.task((cx) => {
      const v = cx.get(s);
      cx.shield();
      const d = deferred();
      loads.push(d);
      return d.promise.then((x) => x + v);
    });
    const seen = [];
    const r = root((r) => {
      r.effect((cx) => {
        seen.push(cx.loading(t) ? "loading" : cx.get(t));
      });
    });
    c.set(s, 2);
    loads[0].resolve("a");
    await settle();
    expect(loads.length).toBe(2);
    loads[1].resolve("b");
    await settle();
    expect(seen).toEqual(["loading", "a1", "loading", "b2"]);
    c.dispose(r);
  });

  test("a spawn that returns its promise without awaiting it completes, then runs once more", async () => {
    const s = signal(1);
    const log = [];
    const loads = [];
    const r = root((r) => {
      r.spawn((cx) => {
        const v = cx.get(s);
        cx.shield();
        cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
        const d = deferred();
        loads.push(d);
        return d.promise.then(() => { log.push("done " + v); });
      });
    });
    c.set(s, 2);
    expect(loads.length).toBe(1);
    loads[0].resolve();
    await settle();
    expect(log).toEqual(["done 1", "abort 1"]);
    expect(loads.length).toBe(2);
    c.dispose(r);
  });

  test("a spawn whose returned promise fails, handled by its own recover, runs once more", async () => {
    const s = signal(1);
    const runs = [];
    const errors = [];
    const loads = [];
    const r = root((r) => {
      r.spawn((cx) => {
        runs.push(cx.get(s));
        cx.shield();
        cx.recover((err) => { errors.push(err.error); });
        const d = deferred();
        loads.push(d);
        return d.promise;
      });
    });
    c.set(s, 2);
    loads[0].reject("boom");
    await settle();
    expect(errors).toEqual(["boom"]);
    expect(runs).toEqual([1, 2]);
    c.dispose(r);
  });

  test("a spawn's next await after a held-back change still resumes", async () => {
    const s = signal(1);
    const log = [];
    const d1 = deferred();
    const d2 = deferred();
    const r = root((r) => {
      r.spawn(async (cx) => {
        const v = cx.get(s);
        if (v === 1) {
          cx.shield();
          await cx.suspend(d1.promise);
          log.push("first " + v);
          await cx.suspend(d2.promise);
          log.push("second " + v);
        } else {
          log.push("run " + v);
        }
      });
    });
    c.set(s, 2);
    d1.resolve();
    await settle();
    d2.resolve();
    await settle();
    expect(log).toEqual(["first 1", "second 1", "run 2"]);
    c.dispose(r);
  });
});

describe("a soft shield's lifetime", () => {
  test("a task that shields and returns at once runs again on the next change", () => {
    const s = signal(1);
    const t = c.task((cx) => {
      const v = cx.get(s);
      cx.shield();
      return v;
    });
    expect(c.peek(t)).toBe(1);
    c.set(s, 2);
    expect(c.peek(t)).toBe(2);
  });

  test("it ends with its run: a later run that does not shield is ended by a change", async () => {
    const s = signal(1);
    const log = [];
    const t = c.task(async (cx) => {
      const v = cx.get(s);
      if (v === 1) {
        cx.shield();
        return v;
      }
      cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
      await cx.suspend(new Promise(() => {}));
    });
    const r = root((r) => {
      r.effect((cx) => { cx.get(t); });
    });
    /** An async fn's run loads until its promise settles, even one that
     *  returns at once. */
    await settle();
    c.set(s, 2);
    c.set(s, 3);
    expect(log).toEqual(["abort 2"]);
    c.dispose(r);
  });

  test("a spawn's soft shield ends with its run: a later run that does not shield is ended by a change", async () => {
    const s = signal(1);
    const log = [];
    const r = root((r) => {
      r.spawn(async (cx) => {
        const v = cx.get(s);
        if (v === 1) {
          cx.shield();
          return;
        }
        cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
        await cx.suspend(new Promise(() => {}));
      });
    });
    await settle();
    c.set(s, 2);
    c.set(s, 3);
    expect(log).toEqual(["abort 2"]);
    c.dispose(r);
  });

  test("a task's c.shield(true) is a soft shield: a change does not abort it", async () => {
    const s = signal(1);
    const log = [];
    const loads = [];
    const t = c.task(async (cx) => {
      const v = cx.get(s);
      cx.shield(true);
      cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
      const d = deferred();
      loads.push(d);
      return (await cx.suspend(d.promise)) + v;
    });
    const r = root((r) => {
      r.effect((cx) => { cx.get(t); });
    });
    c.set(s, 2);
    expect(log).toEqual([]);
    loads[0].resolve("a");
    await settle();
    expect(loads.length).toBe(2);
    c.dispose(r);
  });
});

describe("a soft shield in a guarded step's window", () => {
  test("an owner that re-runs in the window waits for the continuation's step, and its next suspend stops the run", async () => {
    const s = signal(1);
    const g = deferred();
    const log = [];
    const r = root((r) => {
      r.effect((cx) => {
        const v = cx.get(s);
        log.push("owner " + v);
        if (v === 1) {
          cx.spawn(async (cx) => {
            cx.shield();
            cx.cleanup(() => log.push("clean"));
            const x = await cx.suspend(g.promise);
            log.push("continued " + x);
            await cx.suspend(tick());
            log.push("never");
          });
        }
      });
    });
    g.resolve("a");
    queueMicrotask(() => c.set(s, 2));
    await settle();
    expect(log).toEqual(["owner 1", "continued a", "clean", "owner 2"]);
    c.dispose(r);
  });

  test("a disposal in the window waits for the continuation's step, and its next suspend stops the run", async () => {
    const g = deferred();
    const log = [];
    let sp;
    const r = root((r) => {
      sp = r.spawn(async (cx) => {
        cx.shield();
        cx.cleanup(() => log.push("clean"));
        const x = await cx.suspend(g.promise);
        log.push("continued " + x);
        await cx.suspend(tick());
        log.push("never");
      });
    });
    g.resolve("a");
    queueMicrotask(() => c.dispose(r));
    await settle();
    expect(log).toEqual(["continued a", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
  });

  test("a task's owner disposed in the window waits for its continuation, whose next suspend stops the run", async () => {
    const g = deferred();
    const log = [];
    let t;
    const r = root((r) => {
      t = r.task(async (cx) => {
        cx.shield();
        cx.cleanup(() => log.push("clean"));
        const x = await cx.suspend(g.promise);
        log.push("continued " + x);
        await cx.suspend(tick());
        log.push("never");
      });
    });
    g.resolve("a");
    queueMicrotask(() => c.dispose(r));
    await settle();
    expect(log).toEqual(["continued a", "clean"]);
    expect(t.is(Status.Disposed)).toBe(true);
  });
});

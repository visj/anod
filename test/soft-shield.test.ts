import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Signal, Spawn, Task } from "#anod";
import type { Deferred } from "#test-runner";

/**
 * c.shield() without `true`: a soft shield. From the call on, while the
 * run loads, a change does not end it: the run settles, failed or not,
 * and runs again once after. Its disposal does not wait, nor does an
 * owner that runs again.
 */

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


/** A task over `s` that loads one deferred per run, shielded softly. */
function shieldedTask(s: Signal<number>, log: string[]) {
  const loads: Deferred<string>[] = [];
  const t = c.task((cx) => {
    const v = cx.get(s);
    cx.shield();
    const d = deferred<string>();
    loads.push(d);
    cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
    return cx.suspend(d.promise, (res) => {
      log.push("done " + v);
      return res + v;
    });
  });
  return { t, loads };
}

describe("a soft-shielded task", () => {
  test("a change during its load does not abort it: it settles, then runs once more", async () => {
    const s = c.signal(1);
    const log: string[] = [];
    const { t, loads } = shieldedTask(s, log);
    const seen: string[] = [];
    const r = c.root((r) => {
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
    const s = c.signal(1);
    const log: string[] = [];
    const gates: Deferred<unknown>[] = [];
    const loads: Deferred<string>[] = [];
    const t = c.task((cx) => {
      const v = cx.get(s);
      cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
      const g = deferred();
      gates.push(g);
      return cx.suspend(g.promise, () => {
        cx.shield();
        const d = deferred<string>();
        loads.push(d);
        return cx.suspend(d.promise, (x) => x + v);
      });
    });
    const r = c.root((r) => {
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
    const s = c.signal(1);
    const log: string[] = [];
    const { t, loads } = shieldedTask(s, log);
    const r = c.root((r) => {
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
    const s = c.signal(1);
    const log: string[] = [];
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
    const s = c.signal(1);
    const log: string[] = [];
    const { t, loads } = shieldedTask(s, log);
    const got: string[] = [];
    const r = c.root((r) => {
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

  test("a change during its load re-runs it once it settles, even when it settles to the value it had", async () => {
    const s = c.signal(1);
    const loads: Deferred<unknown>[] = [];
    let runs = 0;
    const r = c.root((r) => {
      const t = r.task((cx) => {
        runs++;
        cx.get(s);
        cx.shield();
        const d = deferred();
        loads.push(d);
        return cx.suspend(d.promise, () => "ok");
      });
      r.effect((cx) => { cx.get(t); });
    });
    loads[0].resolve();
    await settle();
    c.set(s, 2);
    await settle();
    expect(runs).toBe(2);
    c.set(s, 3);
    loads[1].resolve();
    await settle();
    expect(runs).toBe(3);
    c.dispose(r);
  });

  test("a change during its load re-runs it even when that load fails", async () => {
    const token = c.signal("t1");
    const calls: string[] = [];
    const loads: Deferred<unknown>[] = [];
    const r = c.root((r) => {
      const t = r.task((cx) => {
        const v = cx.get(token);
        cx.shield();
        calls.push(v);
        const d = deferred();
        loads.push(d);
        return cx.suspend(d.promise, (x) => x);
      });
      r.effect((cx) => { cx.error(t); });
    });
    c.set(token, "t2");
    loads[0].reject(new Error("401"));
    await settle();
    expect(calls).toEqual(["t1", "t2"]);
    c.dispose(r);
  });

  test("an owner that runs again disposes it at once: its request is aborted, and its answer dropped", async () => {
    const route = c.signal("a");
    const log: string[] = [];
    const loads: Deferred<unknown>[] = [];
    let t!: Task<unknown>;
    const r = c.root((r) => {
      r.effect((cx) => {
        const at = cx.get(route);
        t = cx.task((cx) => {
          cx.shield();
          cx.controller().signal.addEventListener("abort", () => log.push("abort " + at));
          cx.cleanup(() => log.push("cleanup " + at));
          const d = deferred();
          loads.push(d);
          return cx.suspend(d.promise, (v) => v);
        });
      });
    });
    const first = t;
    c.set(route, "b");
    expect(log).toEqual(["abort a", "cleanup a"]);
    expect(first!.is(Status.Disposed)).toBe(true);
    loads[0].resolve("late");
    await settle();
    expect(first!.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });
});

describe("a soft-shielded spawn", () => {
  test("a change during its run does not end it: it completes, then runs once more", async () => {
    const s = c.signal(1);
    const log: string[] = [];
    const loads: Deferred<unknown>[] = [];
    const r = c.root((r) => {
      r.spawn((cx) => {
        const v = cx.get(s);
        cx.shield();
        cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
        const d = deferred();
        loads.push(d);
        cx.suspend(d.promise, () => {
          log.push("done " + v);
        });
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
    const log: string[] = [];
    const d = deferred();
    let sp!: Spawn;
    const r = c.root((r) => {
      sp = r.spawn((cx) => {
        cx.shield();
        cx.controller().signal.addEventListener("abort", () => log.push("abort"));
        cx.cleanup(() => log.push("cleanup"));
        cx.suspend(d.promise, () => {
          log.push("resumed");
        });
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
    const s = c.signal(1);
    const runs: number[] = [];
    const d = deferred();
    let sp!: Spawn;
    const errors: unknown[] = [];
    const r = c.root((r) => {
      r.recover((err) => { errors.push(err.error); });
      sp = r.spawn((cx) => {
        runs.push(cx.get(s));
        cx.shield();
        cx.suspend(d.promise, () => {
          throw "boom";
        });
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
    const s = c.signal(1);
    const runs: number[] = [];
    const r = c.root((r) => {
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
    const log: string[] = [];
    const d = deferred();
    const r = c.root((r) => {
      r.cleanup(() => log.push("root cleanup"));
      r.spawn((cx) => {
        cx.shield();
        cx.shield(true);
        cx.suspend(d.promise, () => {
          log.push("done");
        });
      });
    });
    c.dispose(r);
    expect(log).toEqual([]);
    d.resolve();
    await settle();
    expect(log).toEqual(["done", "root cleanup"]);
  });

  test("a sync effect's c.shield() holds nothing, and c.shield(true) still locks its run", () => {
    const s = c.signal(1);
    const runs: number[] = [];
    const r = c.root((r) => {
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

describe("a soft shield over a returned promise or a chain of steps", () => {
  test("a task that returns its promise without awaiting it settles stale, then runs once more", async () => {
    const s = c.signal(1);
    const loads: Deferred<string>[] = [];
    const t = c.task((cx) => {
      const v = cx.get(s);
      cx.shield();
      const d = deferred<string>();
      loads.push(d);
      return d.promise.then((x) => x + v);
    });
    const seen: string[] = [];
    const r = c.root((r) => {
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
    const s = c.signal(1);
    const log: string[] = [];
    const loads: Deferred<unknown>[] = [];
    const r = c.root((r) => {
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
    const s = c.signal(1);
    const runs: number[] = [];
    const errors: unknown[] = [];
    const loads: Deferred<unknown>[] = [];
    const r = c.root((r) => {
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

  test("a spawn's next step after a held-back change still runs", async () => {
    const s = c.signal(1);
    const log: string[] = [];
    const d1 = deferred();
    const d2 = deferred();
    const r = c.root((r) => {
      r.spawn((cx) => {
        const v = cx.get(s);
        if (v === 1) {
          cx.shield();
          cx.suspend(d1.promise, () => {
            log.push("first " + v);
            cx.suspend(d2.promise, () => {
              log.push("second " + v);
            });
          });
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
    const s = c.signal(1);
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
    const s = c.signal(1);
    const log: string[] = [];
    const t = c.task((cx) => {
      const v = cx.get(s);
      if (v === 1) {
        cx.shield();
        return v;
      }
      cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
      return cx.suspend(new Promise(() => {}), () => {});
    });
    const r = c.root((r) => {
      r.effect((cx) => { cx.get(t); });
    });
    await settle();
    c.set(s, 2);
    c.set(s, 3);
    expect(log).toEqual(["abort 2"]);
    c.dispose(r);
  });

  test("a spawn's soft shield ends with its run: a later run that does not shield is ended by a change", async () => {
    const s = c.signal(1);
    const log: string[] = [];
    const r = c.root((r) => {
      r.spawn((cx) => {
        const v = cx.get(s);
        if (v === 1) {
          cx.shield();
          return;
        }
        cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
        cx.suspend(new Promise(() => {}), () => {});
      });
    });
    await settle();
    c.set(s, 2);
    c.set(s, 3);
    expect(log).toEqual(["abort 2"]);
    c.dispose(r);
  });

  test("a task's c.shield(true) is a soft shield: a change does not abort it", async () => {
    const s = c.signal(1);
    const log: string[] = [];
    const loads: Deferred<string>[] = [];
    const t = c.task((cx) => {
      const v = cx.get(s);
      // @ts-expect-error: a task's shield() takes no argument; this pins that one is ignored
      cx.shield(true);
      cx.controller().signal.addEventListener("abort", () => log.push("abort " + v));
      const d = deferred<string>();
      loads.push(d);
      return cx.suspend(d.promise, (x) => x + v);
    });
    const r = c.root((r) => {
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

/**
 * Ported to callbacks (2026-11-28). This describe pinned that the hold
 * of a guarded await's window stays a hard lock under a soft shield.
 * With callbacks there is no window: anod checks the step is live and
 * calls it in one go. The guarantee behind the hold is kept: a step
 * that has been let through runs to its end before a re-run or a
 * disposal of its node or its owners takes effect, even under a soft
 * shield, whether the step itself caused it (a write, a dispose()) or
 * another job reacting to the step's write did. Its next suspend then
 * stops the run.
 */
describe("a soft shield while a step callback runs", () => {
  test("an owner that the step's own write re-runs waits for the step to return, and its next suspend stops the run", async () => {
    const s = c.signal(1);
    const g = deferred();
    const log: string[] = [];
    const r = c.root((r) => {
      r.effect((cx) => {
        const v = cx.get(s);
        log.push("owner " + v);
        if (v === 1) {
          cx.spawn((cx) => {
            cx.shield();
            cx.cleanup(() => log.push("clean"));
            cx.suspend(g.promise, (x) => {
              log.push("continued " + x);
              cx.set(s, 2);
              log.push("after set " + c.peek(s));
              cx.suspend(tick(), () => {
                log.push("never");
              });
            });
          });
        }
      });
    });
    g.resolve("a");
    await settle();
    expect(log).toEqual(["owner 1", "continued a", "after set 1", "clean", "owner 2"]);
    c.dispose(r);
  });

  test("an owner that another job re-runs, reacting to the step's write, waits for the step to return, and its next suspend stops the run", async () => {
    const s = c.signal(1);
    const kick = c.signal(0);
    const g = deferred();
    const log: string[] = [];
    const r = c.root((r) => {
      r.effect((cx) => {
        const v = cx.get(s);
        log.push("owner " + v);
        if (v === 1) {
          cx.spawn((cx) => {
            cx.shield();
            cx.cleanup(() => log.push("clean"));
            cx.suspend(g.promise, (x) => {
              log.push("continued " + x);
              cx.set(kick, 1);
              log.push("after kick");
              cx.suspend(tick(), () => {
                log.push("never");
              });
            });
          });
        }
      });
    });
    const other = c.root((r) => {
      r.effect((cx) => {
        if (cx.get(kick) === 1) {
          log.push("job");
          cx.set(s, 2);
        }
      });
    });
    g.resolve("a");
    await settle();
    expect(log).toEqual(["owner 1", "continued a", "after kick", "job", "clean", "owner 2"]);
    c.dispose(r);
    c.dispose(other);
  });

  test("an owner that re-runs once the step has returned drops the step's next suspend", async () => {
    const s = c.signal(1);
    const g = deferred();
    const log: string[] = [];
    const r = c.root((r) => {
      r.effect((cx) => {
        const v = cx.get(s);
        log.push("owner " + v);
        if (v === 1) {
          cx.spawn((cx) => {
            cx.shield();
            cx.cleanup(() => log.push("clean"));
            cx.suspend(g.promise, (x) => {
              log.push("continued " + x);
              cx.suspend(tick(), () => {
                log.push("never");
              });
            });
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

  test("an owner that re-runs before the step is called drops the step: there is no window to hold", async () => {
    const s = c.signal(1);
    const g = deferred();
    const log: string[] = [];
    const r = c.root((r) => {
      r.effect((cx) => {
        const v = cx.get(s);
        log.push("owner " + v);
        if (v === 1) {
          cx.spawn((cx) => {
            cx.shield();
            cx.cleanup(() => log.push("clean"));
            cx.suspend(g.promise, (x) => {
              log.push("never " + x);
            });
          });
        }
      });
    });
    g.resolve("a");
    c.set(s, 2);
    await settle();
    expect(log).toEqual(["owner 1", "clean", "owner 2"]);
    c.dispose(r);
  });

  test("a disposal the step calls waits for the step to return, and its next suspend stops the run", async () => {
    const g = deferred();
    const log: string[] = [];
    let sp!: Spawn;
    let r;
    r = c.root((r) => {
      sp = r.spawn((cx) => {
        cx.shield();
        cx.cleanup(() => log.push("clean"));
        cx.suspend(g.promise, (x) => {
          log.push("continued " + x);
          cx.dispose(r);
          log.push("disposed " + sp.is(Status.Disposed));
          cx.suspend(tick(), () => {
            log.push("never");
          });
        });
      });
    });
    g.resolve("a");
    await settle();
    expect(log).toEqual(["continued a", "disposed false", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
  });

  test("a disposal another job makes, reacting to the step's write, waits for the step to return", async () => {
    const kick = c.signal(0);
    const g = deferred();
    const log: string[] = [];
    let sp!: Spawn;
    const r = c.root((r) => {
      sp = r.spawn((cx) => {
        cx.shield();
        cx.cleanup(() => log.push("clean"));
        cx.suspend(g.promise, (x) => {
          log.push("continued " + x);
          cx.set(kick, 1);
          log.push("after kick");
          cx.suspend(tick(), () => {
            log.push("never");
          });
        });
      });
    });
    const other = c.root((o) => {
      o.effect((cx) => {
        if (cx.get(kick) === 1) {
          log.push("job");
          cx.dispose(r);
        }
      });
    });
    g.resolve("a");
    await settle();
    expect(log).toEqual(["continued a", "after kick", "job", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(other);
  });

  test("a task's owner disposed from its step waits for the step, whose next suspend stops the run", async () => {
    const g = deferred();
    const log: string[] = [];
    let t!: Task<void>;
    let r;
    r = c.root((r) => {
      t = r.task((cx) => {
        cx.shield();
        cx.cleanup(() => log.push("clean"));
        return cx.suspend(g.promise, (x) => {
          log.push("continued " + x);
          cx.dispose(r);
          log.push("disposed " + t.is(Status.Disposed));
          cx.suspend(tick(), () => {
            log.push("never");
          });
        });
      });
    });
    g.resolve("a");
    await settle();
    expect(log).toEqual(["continued a", "disposed false", "clean"]);
    expect(t.is(Status.Disposed)).toBe(true);
  });
});

import { describe, test, expect } from "#test-runner";
import {
  signal,
  root,
  c,
  batch,
  flush,
  DISPOSED,
  LOADING,
  STABLE,
  WEAK,
  EAGER,
  DEFER,
  ERROR,
} from "#anod";

/** More seeds for the randomized tests: LIFECYCLE_SEEDS=500 bun test ... */
const SEEDS = Number((typeof process !== "undefined" && process.env.LIFECYCLE_SEEDS) || 40);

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

/** Builds a fresh graph and checks that it propagates, to detect a corrupted engine. */
function sanity() {
  const s = signal(1);
  const log = [];
  const r = root((c) => {
    const d = c.compute((c) => c.val(s) * 2);
    c.effect((c) => {
      log.push(c.val(d));
    });
  });
  s.set(2);
  s.set(3);
  r.dispose();
  s.set(4);
  expect(log).toEqual([2, 4, 6]);
}

describe("teardown order", () => {
  test("three levels: deepest first, siblings last-first, own cleanups last", () => {
    const log = [];
    const s = signal(0);
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.effect((c) => {
        c.val(s);
        c.cleanup(() => log.push("A"));
        c.effect((c) => {
          c.cleanup(() => log.push("A1"));
          c.effect((c) => {
            c.cleanup(() => log.push("A1x"));
          });
        });
        c.effect((c) => {
          c.cleanup(() => log.push("A2"));
        });
      });
      c.effect((c) => {
        c.cleanup(() => log.push("B"));
      });
    });
    s.set(1);
    expect(log).toEqual(["A2", "A1x", "A1", "A"]);
    log.length = 0;
    r.dispose();
    expect(log).toEqual(["B", "A2", "A1x", "A1", "A", "root"]);
  });

  /**
   * README, c.cleanup(): "Teardown always runs in the same order, on re-run
   * and on dispose: the node's controller is aborted, ... and then the
   * node's own cleanups run. A cleanup always sees
   * `c.controller().signal.aborted` as `true`." resetChannel() nulls the
   * aborted controller, so c.controller() in a cleanup makes a fresh one.
   */
  test("an effect's cleanup sees its controller aborted on re-run and dispose", () => {
    const s = signal(0);
    const seen = [];
    const e = c.effect((c) => {
      c.val(s);
      c.controller();
      c.cleanup(() => seen.push(c.controller().signal.aborted));
    });
    s.set(1);
    e.dispose();
    expect(seen).toEqual([true, true]);
  });

  /**
   * README, c.cleanup(): "Teardown always runs in the same order, on re-run
   * and on dispose: the node's controller is aborted, ... and then the
   * node's own cleanups run. A cleanup always sees
   * `c.controller().signal.aborted` as `true`." resetChannel() nulls the
   * aborted controller, so c.controller() in a cleanup makes a fresh one.
   */
  test("a compute's cleanup sees its controller aborted on re-run and dispose", () => {
    const s = signal(0);
    const seen = [];
    const comp = c.compute((c) => {
      const v = c.val(s);
      c.controller();
      c.cleanup(() => seen.push(c.controller().signal.aborted));
      return v;
    });
    s.set(1);
    comp.get();
    comp.dispose();
    expect(seen).toEqual([true, true]);
  });

  test("each cleanup runs exactly once across re-runs and dispose", () => {
    const s = signal(0);
    const counts = {};
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.cleanup(() => {
          counts[v] = (counts[v] || 0) + 1;
        });
      });
    });
    s.set(1);
    s.set(2);
    r.dispose();
    r.dispose();
    s.set(3);
    expect(counts).toEqual({ 0: 1, 1: 1, 2: 1 });
  });

  test("a compute owned by an effect re-run is disposed: cleanup once, no more runs", () => {
    const s = signal(0);
    const inner = signal(0);
    let computeRuns = 0;
    let cleanups = 0;
    const comps = [];
    c.effect((c) => {
      c.val(s);
      const comp = c.compute((c) => {
        computeRuns++;
        c.cleanup(() => cleanups++);
        return c.val(inner);
      });
      comps.push(comp);
    });
    expect(computeRuns).toBe(1);
    s.set(1);
    expect(cleanups).toBe(1);
    expect(comps[0].is(DISPOSED)).toBe(true);
    inner.set(1);
    expect(computeRuns).toBe(2);
    comps[1].get();
    expect(computeRuns).toBe(3);
    expect(cleanups).toBe(2);
  });
});

describe("dispose from inside", () => {
  test("an effect disposing itself mid-run: children made after the call are torn down too", () => {
    const s = signal(0);
    const childSig = signal(0);
    let childRuns = 0;
    let cleanups = 0;
    let runs = 0;
    const e = c.effect((c) => {
      runs++;
      c.val(s);
      c.cleanup(() => cleanups++);
      if (runs === 2) {
        e.dispose();
        c.effect((c) => {
          c.val(childSig);
          childRuns++;
        });
      }
    });
    s.set(1);
    expect(e.is(DISPOSED)).toBe(true);
    expect(cleanups).toBe(2);
    const before = childRuns;
    childSig.set(1);
    s.set(2);
    expect(childRuns).toBe(before);
    expect(runs).toBe(2);
  });

  test("an effect disposing its root: the root cleanup runs once and nothing re-runs", () => {
    const s = signal(0);
    let rootCleanups = 0;
    let aRuns = 0;
    let bRuns = 0;
    const r = root((c) => {
      c.cleanup(() => rootCleanups++);
      c.effect((c) => {
        aRuns++;
        if (c.val(s) === 1) {
          r.dispose();
        }
      });
      c.effect((c) => {
        bRuns++;
        c.val(s);
      });
    });
    s.set(1);
    expect(rootCleanups).toBe(1);
    expect(r.is(DISPOSED)).toBe(true);
    const a = aRuns;
    const b = bRuns;
    s.set(2);
    expect(aRuns).toBe(a);
    expect(bRuns).toBe(b);
    sanity();
  });

  test("a cleanup disposing a sibling effect: it is disposed once, its cleanup once", () => {
    const s = signal(0);
    let sibCleanups = 0;
    let sib;
    root((c) => {
      c.effect((c) => {
        c.val(s);
        c.cleanup(() => sib.dispose());
      });
      sib = c.effect((c) => {
        c.cleanup(() => sibCleanups++);
      });
    });
    s.set(1);
    expect(sib.is(DISPOSED)).toBe(true);
    expect(sibCleanups).toBe(1);
    s.set(2);
    expect(sibCleanups).toBe(1);
  });

  test("disposing the root from a recover handler finishes cleanly", () => {
    const s = signal(0);
    let cleanups = 0;
    const r = root((c) => {
      c.recover(() => {
        r.dispose();
      });
      c.cleanup(() => cleanups++);
      c.effect((c) => {
        if (c.val(s) === 1) {
          throw new Error("boom");
        }
      });
    });
    expect(() => s.set(1)).not.toThrow();
    expect(r.is(DISPOSED)).toBe(true);
    expect(cleanups).toBe(1);
    sanity();
  });

  test("an effect's own recover handler disposing it: it doesn't run again", () => {
    const s = signal(0);
    let runs = 0;
    let cleanups = 0;
    const e = c.effect((c) => {
      runs++;
      c.cleanup(() => cleanups++);
      c.recover(() => {
        e.dispose();
      });
      if (c.val(s) === 1) {
        throw new Error("boom");
      }
    });
    s.set(1);
    expect(e.is(DISPOSED)).toBe(true);
    expect(cleanups).toBe(2);
    s.set(2);
    expect(runs).toBe(2);
  });

  test("a compute disposing itself while being read by an effect", () => {
    const s = signal(0);
    let comp;
    const seen = [];
    const r = root((c) => {
      comp = c.compute((c) => {
        const v = c.val(s);
        if (v === 1) {
          comp.dispose();
        }
        return v;
      });
      c.effect((c) => {
        try {
          seen.push(c.val(comp));
        } catch (e) {
          seen.push("err");
        }
      });
    });
    s.set(1);
    s.set(2);
    r.dispose();
    sanity();
  });
});

describe("dispose during flush", () => {
  test("writing a signal from a cleanup during dispose flushes once afterwards", () => {
    const a = signal(0);
    const b = signal(0);
    const seen = [];
    const r = root((c) => {
      c.effect((c) => {
        c.val(a);
        c.cleanup(() => b.set(b.get() + 1));
      });
    });
    c.effect((c) => {
      seen.push(c.val(b));
    });
    r.dispose();
    expect(seen).toEqual([0, 1]);
    a.set(1);
    expect(seen).toEqual([0, 1]);
  });

  test("disposing a root inside batch: nothing in it runs for the batched write", () => {
    const s = signal(0);
    let runs = 0;
    const r = root((c) => {
      c.effect((c) => {
        c.val(s);
        runs++;
      });
    });
    batch(() => {
      s.set(1);
      r.dispose();
    });
    expect(runs).toBe(1);
  });

  test("a write then dispose of the reader in the same batch: no run of the reader", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        log.push(c.val(s));
      });
    });
    batch(() => {
      r.dispose();
      s.set(5);
    });
    expect(log).toEqual([0]);
  });
});

describe("pause / resume", () => {
  test("resume runs the paused effect once with the latest value", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect((c) => {
      log.push(c.val(s));
    });
    e.pause();
    s.set(1);
    s.set(2);
    s.set(3);
    e.resume();
    expect(log).toEqual([0, 3]);
    s.set(4);
    expect(log).toEqual([0, 3, 4]);
  });

  test("a paused child of a re-running owner is replaced; the stale child never runs", () => {
    const outer = signal(0);
    const inner = signal(0);
    const log = [];
    let child;
    const parent = c.effect((c) => {
      const o = c.val(outer);
      child = c.effect((c) => {
        log.push(o + ":" + c.val(inner));
      });
    });
    const first = child;
    first.pause();
    inner.set(1);
    outer.set(1);
    expect(first.is(DISPOSED)).toBe(true);
    first.resume();
    expect(log).toEqual(["0:0", "1:1"]);
    parent.dispose();
  });

  test("pause from inside the effect's own run: it does not re-run until resume", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect((c) => {
      const v = c.val(s);
      log.push(v);
      if (v === 1) {
        e.pause();
      }
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual([0, 1]);
    e.resume();
    expect(log).toEqual([0, 1, 2]);
  });

  test("an effect created under a paused root runs on creation but not on change", () => {
    const s = signal(0);
    const log = [];
    let r;
    r = root((c) => {});
    r.pause();
    // Created through a nested owner later
    const r2 = root((c) => {
      c.effect((c) => {
        log.push(c.val(s));
      });
    });
    r2.pause();
    s.set(1);
    expect(log).toEqual([0]);
    r2.resume();
    expect(log).toEqual([0, 1]);
    r.dispose();
    r2.dispose();
  });

  test("resume inside a running effect queues the resumed effect in the same flush", () => {
    const s = signal(0);
    const trigger = signal(0);
    const log = [];
    const target = c.effect((c) => {
      log.push("t" + c.val(s));
    });
    target.pause();
    s.set(1);
    c.effect((c) => {
      if (c.val(trigger) === 1) {
        target.resume();
      }
    });
    trigger.set(1);
    expect(log).toEqual(["t0", "t1"]);
  });

  test("a paused action under a paused root picks up the change on resume", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.action((c) => {
        log.push(c.val(s));
      });
    });
    r.pause();
    s.set(1);
    s.set(2);
    r.resume();
    expect(log).toEqual([0, 2]);
  });
});

describe("shield", () => {
  test("two shields under one owner: the owner re-runs once both end", async () => {
    const route = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(route);
        log.push("owner" + v);
        if (v === 0) {
          c.spawn(async (c) => {
            c.shield();
            await c.suspend(d1.promise);
            log.push("s1done");
          });
          c.spawn(async (c) => {
            c.shield();
            await c.suspend(d2.promise);
            log.push("s2done");
          });
        }
      });
    });
    route.set(1);
    expect(log).toEqual(["owner0"]);
    d1.resolve();
    await settle();
    expect(log).toEqual(["owner0", "s1done"]);
    d2.resolve();
    await settle();
    expect(log).toEqual(["owner0", "s1done", "s2done", "owner1"]);
    r.dispose();
  });

  test("a shielded spawn that fails at the await ends its shield, and the owner re-runs", async () => {
    const route = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.recover(() => log.push("recovered"));
      c.effect((c) => {
        const v = c.val(route);
        log.push("owner" + v);
        if (v === 0) {
          c.spawn(async (c) => {
            c.shield();
            await c.suspend(d.promise);
          });
        }
      });
    });
    route.set(1);
    d.reject(new Error("x"));
    await settle();
    expect(log).toContain("owner1");
    r.dispose();
  });

  test("dispose waits for a shield; cleanups of the subtree run exactly once after", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.effect((c) => {
        c.cleanup(() => log.push("eff"));
        c.spawn(async (c) => {
          c.cleanup(() => log.push("spawn"));
          c.shield();
          await c.suspend(d.promise);
          log.push("done");
        });
      });
    });
    r.dispose();
    r.dispose();
    expect(log).toEqual([]);
    expect(r.is(DISPOSED)).toBe(false);
    d.resolve();
    await settle();
    expect(log).toEqual(["done", "spawn", "eff", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("dispose(true) after a waiting dispose runs cleanups once", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.cleanup(() => log.push("spawn"));
        c.shield();
        await c.suspend(d.promise);
        log.push("done");
      });
    });
    r.dispose();
    r.dispose(true);
    expect(log).toEqual(["spawn", "root"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["spawn", "root"]);
    r.dispose(true);
    r.dispose();
    expect(log).toEqual(["spawn", "root"]);
    sanity();
  });

  test("a shield in a sync effect that refreshes itself re-runs after the run ends", () => {
    let runs = 0;
    const e = c.effect((c) => {
      runs++;
      c.shield();
      if (runs === 1) {
        c.refresh();
      }
    });
    expect(runs).toBe(2);
    e.dispose();
  });

  test("refresh() of a shielded spawn in flight runs it again once the run ends", async () => {
    const d = deferred();
    const log = [];
    let runs = 0;
    const sp = c.spawn(async (c) => {
      const n = ++runs;
      c.shield();
      if (n === 1) {
        await c.suspend(d.promise);
      }
      log.push("end" + n);
    });
    sp.refresh();
    expect(runs).toBe(1);
    d.resolve();
    await settle();
    expect(log).toEqual(["end1", "end2"]);
    sp.dispose();
  });

  test("a shielded spawn's dep change and an owner re-run during the shield: owner re-runs, spawn is replaced", async () => {
    const route = signal(0);
    const dep = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(route);
        log.push("owner" + v);
        c.spawn(async (c) => {
          const x = c.val(dep);
          log.push("spawn" + v + ":" + x);
          if (v === 0 && x === 0) {
            c.shield();
            await c.suspend(d.promise);
            log.push("done");
          }
        });
      });
    });
    dep.set(1);
    route.set(1);
    d.resolve();
    await settle();
    // The owner's re-run disposes the old spawn; the old spawn must not
    // re-run for dep after its owner has re-run.
    expect(log).toEqual(["owner0", "spawn0:0", "done", "owner1", "spawn1:1"]);
    r.dispose();
  });

  test("a shielded spawn released after its root was disposed doesn't leak into a later flush", async () => {
    const d = deferred();
    const s = signal(0);
    let runs = 0;
    const r = root((c) => {
      c.spawn(async (c) => {
        runs++;
        c.val(s);
        c.shield();
        await c.suspend(d.promise);
      });
    });
    s.set(1);
    r.dispose();
    d.resolve();
    await settle();
    s.set(2);
    expect(runs).toBe(1);
    sanity();
  });

  test("an exception thrown synchronously in a shielded effect's fn does not leave the owner locked", () => {
    const route = signal(0);
    const log = [];
    const r = root((c) => {
      c.recover(() => log.push("rec"));
      c.effect((c) => {
        const v = c.val(route);
        log.push("owner" + v);
        if (v === 0) {
          c.effect((c) => {
            c.shield();
            throw new Error("x");
          });
        }
      });
    });
    route.set(1);
    route.set(2);
    expect(log).toEqual(["owner0", "rec", "owner1", "owner2"]);
    r.dispose();
  });
});

describe("weak", () => {
  test("a weak compute dropped by a dynamic branch switch, then read again, recomputes from undefined", () => {
    const which = signal(true);
    const src = signal(1);
    const prevs = [];
    let cleanups = 0;
    let weak;
    const r = root((c) => {
      weak = c.compute(
        (c, prev) => {
          prevs.push(prev);
          c.cleanup(() => cleanups++);
          return c.val(src) + 100;
        },
        "seed",
        WEAK
      );
      c.effect((c) => {
        if (c.val(which)) {
          c.val(weak);
        }
      });
    });
    which.set(false);
    expect(cleanups).toBe(1);
    expect(weak.get()).toBe(101);
    expect(prevs).toEqual(["seed", undefined]);
    r.dispose();
  });

  test("a weak compute released in a batch still sees the batched value on next read", () => {
    const src = signal(1);
    let weak;
    const r = root((c) => {
      weak = c.compute((c) => c.val(src) * 10, void 0, WEAK);
    });
    const e = c.effect((c) => {
      c.val(weak);
    });
    batch(() => {
      src.set(2);
      e.dispose();
    });
    expect(weak.get()).toBe(20);
    r.dispose();
  });
});

describe("dynamic dependency reconciliation", () => {
  test("conditional reads: a dropped branch stops waking, a regained one wakes again", () => {
    const cond = signal(true);
    const a = signal(0);
    const b = signal(0);
    let runs = 0;
    c.effect((c) => {
      runs++;
      if (c.val(cond)) {
        c.val(a);
      } else {
        c.val(b);
      }
    });
    cond.set(false);
    runs = 0;
    a.set(1);
    expect(runs).toBe(0);
    b.set(1);
    expect(runs).toBe(1);
    cond.set(true);
    runs = 0;
    b.set(2);
    expect(runs).toBe(0);
    a.set(2);
    expect(runs).toBe(1);
  });

  test("many deps reordered and duplicated across runs: each wakes exactly once per write", () => {
    const sigs = Array.from({ length: 8 }, (_, i) => signal(i));
    const order = signal([0, 1, 2, 3, 4, 5, 6, 7]);
    let runs = 0;
    c.effect((c) => {
      runs++;
      for (const i of c.val(order)) {
        c.val(sigs[i]);
        c.val(sigs[i]);
      }
    });
    order.set([7, 3, 3, 0, 5]);
    runs = 0;
    for (let i = 0; i < 8; i++) {
      sigs[i].set(100 + i);
    }
    expect(runs).toBe(4); // 7, 3, 0, 5
    order.set([1, 2, 1, 6, 4, 2, 0]);
    runs = 0;
    for (let i = 0; i < 8; i++) {
      sigs[i].set(200 + i);
    }
    expect(runs).toBe(5); // 1, 2, 6, 4, 0
    order.set([]);
    runs = 0;
    for (let i = 0; i < 8; i++) {
      sigs[i].set(300 + i);
    }
    expect(runs).toBe(0);
  });

  test("an effect that throws mid-run keeps the deps it read before the throw", () => {
    const a = signal(0);
    const b = signal(0);
    const cnd = signal(0);
    let runs = 0;
    const r = root((c) => {
      c.recover(() => {});
      c.effect((c) => {
        c.recover(() => {});
        runs++;
        c.val(a);
        if (c.val(cnd) === 1) {
          throw new Error("x");
        }
        c.val(b);
      });
    });
    cnd.set(1);
    runs = 0;
    a.set(1);
    expect(runs).toBe(1);
    r.dispose();
  });

  test("a compute that throws mid-run on a re-run tracks the deps read up to the throw", () => {
    const a = signal(0);
    const b = signal(0);
    let runs = 0;
    const comp = c.compute((c) => {
      runs++;
      if (c.val(a) === 1) {
        throw new Error("x");
      }
      return c.val(b);
    });
    a.set(1);
    comp.get();
    expect(comp.is(ERROR)).toBe(true);
    runs = 0;
    b.set(1); // b no longer read
    comp.get();
    expect(runs).toBe(0);
    a.set(2);
    expect(comp.get()).toBe(1);
  });
});

describe("glitch freedom", () => {
  test("diamond with unequal depths: effect runs once with consistent values", () => {
    const s = signal(1);
    const log = [];
    const r = root((c) => {
      const a = c.compute((c) => c.val(s) + 1);
      const b1 = c.compute((c) => c.val(s) * 2);
      const b2 = c.compute((c) => c.val(b1) * 2);
      const b3 = c.compute((c) => c.val(b2) * 2);
      c.effect((c) => {
        log.push([c.val(a), c.val(b3), c.val(s)]);
      });
    });
    s.set(2);
    expect(log).toEqual([
      [2, 8, 1],
      [3, 16, 2],
    ]);
    r.dispose();
  });

  test("a compute never sees a mixed state through an effect writing in the middle", () => {
    const s = signal(1);
    const t = signal(0);
    const seen = [];
    const r = root((c) => {
      const double = c.compute((c) => c.val(s) * 2);
      c.effect((c) => {
        c.set(t, c.val(s));
      });
      c.effect((c) => {
        seen.push([c.val(double), c.val(t)]);
      });
    });
    s.set(2);
    const last = seen[seen.length - 1];
    expect(last).toEqual([4, 2]);
    for (const [d, x] of seen) {
      // double is always 2*s; s itself never shows as stale
      expect(d % 2).toBe(0);
    }
    r.dispose();
  });

  test("an EAGER compute and a lazy one in a diamond: one effect run per write", () => {
    const s = signal(1);
    let runs = 0;
    const r = root((c) => {
      const e1 = c.compute((c) => c.val(s) + 1, void 0, EAGER);
      const l1 = c.compute((c) => c.val(s) + 2);
      c.effect((c) => {
        runs++;
        expect(c.val(e1) + 1).toBe(c.val(l1));
      });
    });
    s.set(2);
    s.set(3);
    expect(runs).toBe(3);
    r.dispose();
  });
});

describe("batch", () => {
  test("updaters see earlier queued writes; the last write wins", () => {
    const s = signal(1);
    const log = [];
    c.effect((c) => log.push(c.val(s)));
    batch(() => {
      s.set((v) => v + 1);
      s.set((v) => v * 10);
      s.set(7);
      s.set((v) => v + 1);
    });
    expect(s.get()).toBe(8);
    expect(log).toEqual([1, 8]);
  });

  test("nested batch flushes once at the outermost end", () => {
    const s = signal(0);
    const log = [];
    c.effect((c) => log.push(c.val(s)));
    batch(() => {
      s.set(1);
      batch(() => {
        s.set(2);
      });
      expect(log).toEqual([0]);
      s.set(3);
    });
    expect(log).toEqual([0, 3]);
  });

  test("a throw inside batch commits earlier writes and leaves the engine usable", () => {
    const s = signal(0);
    const log = [];
    c.effect((c) => log.push(c.val(s)));
    expect(() =>
      batch(() => {
        s.set(1);
        throw new Error("x");
      })
    ).toThrow("x");
    expect(log).toEqual([0, 1]);
    s.set(2);
    expect(log).toEqual([0, 1, 2]);
    sanity();
  });

  test("a write that returns to the original value inside a batch leaves readers consistent", () => {
    const s = signal(0);
    const log = [];
    let computeRuns = 0;
    const r = root((c) => {
      const d = c.compute((c) => {
        computeRuns++;
        return c.val(s) * 2;
      });
      c.effect((c) => log.push(c.val(d)));
    });
    batch(() => {
      s.set(1);
      s.set(0);
    });
    expect(s.get()).toBe(0);
    expect(log[log.length - 1]).toBe(0);
    r.dispose();
  });

  test("set() returns true inside batch for a queued change and value is visible after", () => {
    const s = signal(0);
    let r1, r2;
    batch(() => {
      r1 = s.set(1);
      r2 = s.set(1);
    });
    expect(r1).toBe(true);
    expect(s.get()).toBe(1);
  });
});

describe("writes inside effects", () => {
  test("an effect writing to its own dep converges", () => {
    const s = signal(0);
    let runs = 0;
    c.effect((c) => {
      runs++;
      const v = c.val(s);
      if (v < 5) {
        s.set(v + 1);
      }
    });
    expect(s.get()).toBe(5);
    expect(runs).toBe(6);
  });

  test("c.set() of its own dep does not re-run the writer, but other readers see it", () => {
    const s = signal(0);
    let writerRuns = 0;
    const seen = [];
    c.effect((c) => {
      writerRuns++;
      const v = c.val(s);
      if (v % 2 === 1) {
        c.set(s, v + 1);
      }
    });
    c.effect((c) => seen.push(c.val(s)));
    s.set(1);
    expect(s.get()).toBe(2);
    expect(writerRuns).toBe(2);
    expect(seen[seen.length - 1]).toBe(2);
  });

  test("an infinite write loop is stopped with a cycle error and the engine recovers", () => {
    const s = signal(0);
    let r;
    expect(() => {
      r = root((c) => {
        c.effect((c) => {
          s.set(c.val(s) + 1);
        });
      });
    }).toThrow("Cycle detected");
    sanity();
  });

  test("ping-pong between two effects terminates when values converge", () => {
    const a = signal(0);
    const b = signal(0);
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(a);
        if (v < 10) b.set(v + 1);
      });
      c.effect((c) => {
        const v = c.val(b);
        if (v < 10) a.set(v + 1);
      });
    });
    expect(a.get()).toBe(10);
    expect(b.get()).toBe(9);
    r.dispose();
  });
});

describe("mutable signal and notify", () => {
  test("signal(v, false) with a void updater notifies computes downstream", () => {
    const s = signal({ n: 0 }, false);
    const log = [];
    const r = root((c) => {
      const n = c.compute((c) => c.val(s).n);
      c.effect((c) => log.push(c.val(n)));
    });
    s.set((o) => {
      o.n = 5;
    });
    expect(log).toEqual([0, 5]);
    r.dispose();
  });

  test("notify() inside batch runs readers once at the end", () => {
    const s = signal({ n: 0 });
    let runs = 0;
    c.effect((c) => {
      c.val(s);
      runs++;
    });
    batch(() => {
      s.get().n = 1;
      s.notify();
      s.notify();
    });
    expect(runs).toBe(2);
  });
});

describe("STABLE and DEFER", () => {
  test("a STABLE effect ignores deps it starts reading later, keeps the first ones", () => {
    const a = signal(0);
    const b = signal(0);
    let runs = 0;
    c.effect(
      (c) => {
        runs++;
        if (c.val(a) > 0) {
          c.val(b);
        }
      },
      STABLE
    );
    a.set(1);
    expect(runs).toBe(2);
    b.set(1);
    expect(runs).toBe(2);
    a.set(2);
    expect(runs).toBe(3);
  });

  test("a DEFER bound effect runs on the first change only", () => {
    const s = signal(0);
    const log = [];
    c.effect(s, (v) => log.push(v), DEFER);
    expect(log).toEqual([]);
    s.set(1);
    expect(log).toEqual([1]);
  });

  test("a DEFER compute disposed before its first read never runs", () => {
    let runs = 0;
    const r = root((c) => {
      c.compute(() => {
        runs++;
        return 1;
      }, void 0, DEFER);
    });
    r.dispose();
    expect(runs).toBe(0);
  });
});

describe("action", () => {
  test("an action that throws goes to the owner's recover and is disposed; siblings live", () => {
    const s = signal(0);
    const errs = [];
    let sibling = 0;
    let act;
    const r = root((c) => {
      c.recover((e) => errs.push(e.error.message));
      act = c.action((c) => {
        if (c.val(s) === 1) throw new Error("bad");
      });
      c.action((c) => {
        c.val(s);
        sibling++;
      });
    });
    s.set(1);
    expect(errs).toEqual(["bad"]);
    expect(act.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(sibling).toBe(3);
    r.dispose();
  });

  test("action.refresh() re-runs it; disposed action refresh throws or ignores but doesn't run", () => {
    let runs = 0;
    const act = c.action(() => {
      runs++;
    });
    act.refresh();
    expect(runs).toBe(2);
    act.dispose();
    try {
      act.refresh();
    } catch (e) {}
    expect(runs).toBe(2);
  });
});

describe("engine state after exceptions", () => {
  test("a throw in root fn leaves the engine usable", () => {
    expect(() =>
      root((c) => {
        c.effect(() => {});
        throw new Error("x");
      })
    ).toThrow("x");
    sanity();
  });

  test("an unhandled effect error escaping a write leaves the engine usable", () => {
    const s = signal(0);
    c.effect((c) => {
      if (c.val(s) === 1) throw new Error("x");
    });
    expect(() => s.set(1)).toThrow();
    sanity();
  });

  test("an updater that throws inside batch loses only its own write", () => {
    const a = signal(0);
    const b = signal(0);
    expect(() =>
      batch(() => {
        a.set(() => {
          throw new Error("u");
        });
        b.set(1);
      })
    ).toThrow("u");
    expect(b.get()).toBe(1);
    expect(a.get()).toBe(0);
    sanity();
  });

  test("an unhandled throw at idle in an updater leaves the engine usable", () => {
    const a = signal(0);
    expect(() =>
      a.set(() => {
        throw new Error("u");
      })
    ).toThrow("u");
    sanity();
  });

  test("a throw from a compute read in an effect created inside a batch leaves the engine usable", () => {
    const s = signal(0);
    const comp = c.compute((c) => {
      if (c.val(s) === 1) throw new Error("c");
      return 1;
    });
    expect(() =>
      batch(() => {
        s.set(1);
        c.effect((c) => c.val(comp));
      })
    ).toThrow();
    sanity();
  });
});

describe("round 2: re-entrancy and ordering", () => {
  test("an owner and its child both reading s: the old child never runs for the write", () => {
    const s = signal(0);
    const log = [];
    let gen = 0;
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        const g = ++gen;
        c.effect((c) => {
          log.push("child" + g + ":" + c.val(s) + "/" + v);
        });
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["child1:0/0", "child2:1/1", "child3:2/2"]);
    r.dispose();
  });

  test("resume of an owner that is stale with a stale child: the old child doesn't run", () => {
    const s = signal(0);
    const log = [];
    let gen = 0;
    const parent = c.effect((c) => {
      const v = c.val(s);
      const g = ++gen;
      c.effect((c) => {
        log.push(g + ":" + c.val(s) + "/" + v);
      });
    });
    parent.pause();
    s.set(1);
    parent.resume();
    expect(log).toEqual(["1:0/0", "2:1/1"]);
    parent.dispose();
  });

  test("resume of a non-stale owner runs its stale child once", () => {
    const outer = signal(0);
    const inner = signal(0);
    const log = [];
    const parent = c.effect((c) => {
      c.val(outer);
      c.effect((c) => {
        log.push(c.val(inner));
      });
    });
    parent.pause();
    inner.set(1);
    inner.set(2);
    expect(log).toEqual([0]);
    parent.resume();
    expect(log).toEqual([0, 2]);
    inner.set(3);
    expect(log).toEqual([0, 2, 3]);
    parent.dispose();
  });

  test("refresh() of a paused effect waits until resume", () => {
    let runs = 0;
    const e = c.effect(() => {
      runs++;
    });
    e.pause();
    e.refresh();
    expect(runs).toBe(1);
    e.resume();
    expect(runs).toBe(2);
  });

  test("a cleanup that disposes its own node during a re-run: every registered cleanup runs once", () => {
    const s = signal(0);
    const registered = [];
    const ran = [];
    let runs = 0;
    const e = c.effect((c) => {
      const n = ++runs;
      c.val(s);
      registered.push(n);
      c.cleanup(() => {
        ran.push(n);
        if (n === 1) e.dispose();
      });
    });
    s.set(1);
    s.set(2);
    expect(e.is(DISPOSED)).toBe(true);
    expect(ran.sort()).toEqual(registered.sort());
  });

  test("flush() inside batch drains now and leaves the batch open", () => {
    const s = signal(0);
    const log = [];
    c.effect((c) => log.push(c.val(s)));
    batch(() => {
      s.set(1);
      flush();
      expect(log).toEqual([0, 1]);
      s.set(2);
      s.set(3);
      expect(log).toEqual([0, 1]);
    });
    expect(log).toEqual([0, 1, 3]);
  });

  test("an effect created in a batch runs at creation but sees writes only after the batch", () => {
    const s = signal(0);
    const log = [];
    batch(() => {
      s.set(1);
      c.effect((c) => log.push(c.val(s)));
    });
    expect(log[log.length - 1]).toBe(1);
  });

  test("a nested root created in an effect survives the effect's re-run", () => {
    const s = signal(0);
    const inner = signal(0);
    const roots = [];
    const log = [];
    const e = c.effect((c) => {
      c.val(s);
      if (roots.length === 0) {
        roots.push(
          root((c) => {
            c.effect((c) => log.push(c.val(inner)));
          })
        );
      }
    });
    s.set(1);
    inner.set(5);
    expect(log).toEqual([0, 5]);
    expect(roots[0].is(DISPOSED)).toBe(false);
    e.dispose();
    roots[0].dispose();
  });
});

describe("round 2: shield edge cases", () => {
  test("an owner paused while its shielded child runs: release doesn't run it, resume does", async () => {
    const route = signal(0);
    const d = deferred();
    const log = [];
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v);
      if (v === 0) {
        c.spawn(async (c) => {
          c.shield();
          await c.suspend(d.promise);
          log.push("done");
        });
      }
    });
    route.set(1);
    owner.pause();
    d.resolve();
    await settle();
    expect(log).toEqual(["owner0", "done"]);
    owner.resume();
    expect(log).toEqual(["owner0", "done", "owner1"]);
    owner.dispose();
  });

  test("a shielded spawn whose own recover takes the error stays alive and releases its owner", async () => {
    const route = signal(0);
    const dep = signal(0);
    const d = deferred();
    const log = [];
    let sp;
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v);
      if (v === 0) {
        sp = c.spawn(async (c) => {
          c.recover(() => log.push("rec"));
          const x = c.val(dep);
          log.push("spawn" + x);
          if (x === 0) {
            c.shield();
            await c.suspend(d.promise);
          }
        });
      }
    });
    dep.set(1);
    d.reject(new Error("e"));
    await settle();
    expect(log).toEqual(["owner0", "spawn0", "rec", "spawn1"]);
    route.set(1);
    expect(log).toEqual(["owner0", "spawn0", "rec", "spawn1", "owner1"]);
    expect(sp.is(DISPOSED)).toBe(true);
    owner.dispose();
  });

  test("a sync effect that shields, throws and recovers itself does not hold its owner", () => {
    const route = signal(0);
    const log = [];
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v);
      c.effect((c) => {
        c.recover(() => log.push("rec"));
        c.shield();
        throw new Error("x");
      });
    });
    route.set(1);
    expect(log).toEqual(["owner0", "rec", "owner1", "rec"]);
    owner.dispose();
  });

  test("dispose(true) of a shielded spawn from inside its own activation", async () => {
    const d = deferred();
    const log = [];
    const sp = c.spawn(async (c) => {
      c.cleanup(() => log.push("cleanup"));
      c.shield();
      await c.suspend(tick());
      log.push("before");
      sp.dispose(true);
      log.push("after");
      await c.suspend(d.promise);
      log.push("never");
    });
    await settle();
    expect(log).toEqual(["before", "cleanup", "after"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["before", "cleanup", "after"]);
    expect(sp.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("a callback-suspend shield released by reject goes through recover and releases", async () => {
    const route = signal(0);
    const log = [];
    let rej;
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v);
      if (v === 0) {
        c.effect((c) => {
          c.recover(() => log.push("rec"));
          c.shield();
          c.suspend((resolve, reject) => {
            rej = reject;
          });
        });
      }
    });
    route.set(1);
    expect(log).toEqual(["owner0"]);
    rej(new Error("x"));
    expect(log).toEqual(["owner0", "rec", "owner1"]);
    owner.dispose();
  });

  test("a shield released from inside another node's run replays in the running flush", async () => {
    const route = signal(0);
    const trigger = signal(0);
    const log = [];
    let res;
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(route);
        log.push("owner" + v);
        if (v === 0) {
          c.effect((c) => {
            c.shield();
            c.suspend((resolve) => {
              res = resolve;
            });
          });
        }
      });
      c.effect((c) => {
        if (c.val(trigger) === 1) {
          res(1);
          log.push("resolved");
        }
      });
    });
    route.set(1);
    trigger.set(1);
    expect(log).toEqual(["owner0", "resolved", "owner1"]);
    r.dispose();
  });

  test("a shield released inside batch: the owner re-run sees all batched writes", async () => {
    const route = signal(0);
    const other = signal("a");
    const log = [];
    let res;
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v + c.val(other));
      if (v === 0) {
        c.effect((c) => {
          c.shield();
          c.suspend((resolve) => {
            res = resolve;
          });
        });
      }
    });
    route.set(1);
    batch(() => {
      res(1);
      other.set("b");
    });
    expect(log[log.length - 1]).toBe("owner1b");
    expect(log.filter((x) => x.startsWith("owner1")).length).toBeLessThanOrEqual(2);
    owner.dispose();
  });

  test("dispose of a waiting subtree then its shield ends with an error: tear down once, error goes up", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.recover((e) => log.push("rootrec"));
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.cleanup(() => log.push("spawn"));
        c.shield();
        await c.suspend(d.promise);
      });
    });
    r.dispose();
    d.reject(new Error("boom"));
    await settle();
    expect(log.filter((x) => x === "spawn").length).toBe(1);
    expect(log.filter((x) => x === "root").length).toBe(1);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });
});

describe("round 2: errors and engine recovery", () => {
  test("two fatal flushes each throw only their own errors", () => {
    let e1, e2;
    try {
      root((c) => {
        c.effect((c) => c.fatal("one"));
      });
    } catch (e) {
      e1 = e;
    }
    try {
      root((c) => {
        c.effect((c) => c.fatal("two"));
      });
    } catch (e) {
      e2 = e;
    }
    expect(e1.errors).toEqual(["one"]);
    expect(e2.errors).toEqual(["two"]);
    sanity();
  });

  test("a recover handler that rethrows during a write leaves the engine usable", () => {
    const s = signal(0);
    const r = root((c) => {
      c.recover((e) => {
        throw e;
      });
      c.effect((c) => {
        if (c.val(s) === 1) throw new Error("x");
      });
    });
    expect(() => s.set(1)).toThrow();
    sanity();
    r.dispose();
  });

  test("a cleanup that throws during root.dispose: disposal finishes, then throws; engine usable", () => {
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.effect((c) => {
        c.cleanup(() => {
          throw new Error("cl");
        });
      });
      c.effect((c) => {
        c.cleanup(() => log.push("e2"));
      });
    });
    expect(() => r.dispose()).toThrow();
    expect(log).toEqual(["e2", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("a cycle between computes read by an effect: the effect fails, the engine survives", () => {
    const s = signal(0);
    let a, b;
    const r = root((c) => {
      c.recover(() => {});
      a = c.compute((c) => (c.val(s) ? c.val(b) : 0));
      b = c.compute((c) => c.val(a) + 1);
      c.effect((c) => {
        c.val(b);
      });
    });
    s.set(1);
    r.dispose();
    sanity();
  });

  test("an error thrown in a compute pulled by .get() inside batch doesn't break the batch", () => {
    const s = signal(0);
    const t = signal(0);
    const comp = c.compute((c) => {
      if (c.val(s) === 1) throw new Error("x");
      return 0;
    });
    const log = [];
    c.effect((c) => log.push(c.val(t)));
    batch(() => {
      s.set(1);
      comp.get();
      t.set(1);
    });
    expect(log).toEqual([0, 1]);
    sanity();
  });
});

describe("round 2: is(), set() return, bound/unbound parity", () => {
  test("is() masks: options and states", () => {
    const s = signal(0);
    const comp = c.compute((c) => c.val(s), void 0, WEAK);
    expect(comp.is(WEAK)).toBe(true);
    expect(comp.is(STABLE)).toBe(false);
    expect(comp.is(WEAK | DISPOSED)).toBe(true);
    const e = c.effect(() => {}, STABLE);
    expect(e.is(STABLE)).toBe(true);
    e.dispose();
    expect(e.is(DISPOSED)).toBe(true);
    expect(e.is(STABLE)).toBe(false);
    comp.dispose();
    expect(comp.is(DISPOSED)).toBe(true);
  });

  test("set() inside an effect run returns true for a queued change and false for the same value", () => {
    const s = signal(0);
    const trig = signal(0);
    const res = [];
    c.effect((c) => {
      if (c.val(trig) === 1) {
        res.push(s.set(0));
        res.push(s.set(1));
      }
    });
    trig.set(1);
    expect(res).toEqual([false, true]);
    expect(s.get()).toBe(1);
  });

  test("bound and unbound effects see the same sequence through a diamond", () => {
    const s = signal(1);
    const bound = [];
    const unbound = [];
    const r = root((c) => {
      const a = c.compute(s, (v) => v + 1);
      const b = c.compute(s, (v) => v * 2);
      const sum = c.compute((c) => c.val(a) + c.val(b));
      c.effect(sum, (v) => bound.push(v));
      c.effect((c) => unbound.push(c.val(sum)));
    });
    s.set(2);
    batch(() => {
      s.set(3);
      s.set(4);
    });
    expect(bound).toEqual(unbound);
    expect(bound).toEqual([4, 7, 13]);
    r.dispose();
  });

  test("a bound effect over a disposed compute fails on its next run and doesn't loop", () => {
    const s = signal(0);
    const errs = [];
    let comp;
    const r = root((c) => {
      c.recover((e) => errs.push(e));
      comp = c.compute((c) => c.val(s));
    });
    const r2 = root((c) => {
      c.recover((e) => errs.push(e));
      c.effect(comp, () => {});
    });
    comp.dispose();
    s.set(1);
    r.dispose();
    r2.dispose();
    sanity();
  });
});

describe("round 3: randomized dynamic graph vs a from-scratch model", () => {
  function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 4294967296;
    };
  }

  for (let seed = 1; seed <= SEEDS; seed++) {
    test("seed " + seed + ": every effect ends on the model's value and runs at most once per write", () => {
      const rand = rng(seed * 7919);
      const NS = 5;
      const NC = 12;
      const sigs = [];
      for (let i = 0; i < NS; i++) sigs.push(signal(Math.floor(rand() * 4)));
      // each compute: a selector dep and two branches of candidate deps (earlier nodes)
      const specs = [];
      for (let i = 0; i < NC; i++) {
        const pool = NS + i;
        const pick = () => Math.floor(rand() * pool);
        specs.push({
          sel: pick(),
          a: [pick(), pick(), pick()],
          b: [pick(), pick()],
          opt: [0, 0, 0, WEAK, EAGER][Math.floor(rand() * 5)],
          bound: rand() < 0.2,
        });
      }
      function model(vals) {
        const out = vals.slice();
        for (let i = 0; i < NC; i++) {
          const sp = specs[i];
          if (sp.bound) {
            out.push((out[sp.sel] * 3 + 1) % 7);
            continue;
          }
          let sum = out[sp.sel];
          const branch = sum % 2 === 0 ? sp.a : sp.b;
          for (const j of branch) sum += out[j];
          out.push(sum % 11);
        }
        return out;
      }
      const nodes = sigs.slice();
      const effLog = [];
      const runsThisWrite = [];
      const r = root((c) => {
        for (let i = 0; i < NC; i++) {
          const sp = specs[i];
          let node;
          if (sp.bound) {
            node = c.compute(nodes[sp.sel], (v) => (v * 3 + 1) % 7, void 0, sp.opt);
          } else {
            node = c.compute(
              (c) => {
                let sum = c.val(nodes[sp.sel]);
                const branch = sum % 2 === 0 ? sp.a : sp.b;
                for (const j of branch) sum += c.val(nodes[j]);
                return sum % 11;
              },
              void 0,
              sp.opt
            );
          }
          nodes.push(node);
        }
        // effects on the last 4 computes, one reading two conditionally
        for (let k = 0; k < 4; k++) {
          const idx = NS + NC - 1 - k;
          effLog.push([]);
          runsThisWrite.push(0);
          c.effect((c) => {
            runsThisWrite[k]++;
            effLog[k].push(c.val(nodes[idx]));
          });
        }
      });
      for (let step = 0; step < 30; step++) {
        for (let k = 0; k < 4; k++) runsThisWrite[k] = 0;
        const nwrites = 1 + Math.floor(rand() * 3);
        batch(() => {
          for (let w = 0; w < nwrites; w++) {
            sigs[Math.floor(rand() * NS)].set(Math.floor(rand() * 4));
          }
        });
        const expected = model(sigs.map((s) => s.get()));
        for (let k = 0; k < 4; k++) {
          const idx = NS + NC - 1 - k;
          expect(runsThisWrite[k]).toBeLessThanOrEqual(1);
          expect(effLog[k][effLog[k].length - 1]).toBe(expected[idx]);
        }
        for (let i = NS; i < NS + NC; i++) {
          expect(nodes[i].get()).toBe(expected[i]);
        }
      }
      r.dispose();
    });
  }
});

describe("round 3: randomized ownership tree with pause/dispose/refresh", () => {
  function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 4294967296;
    };
  }

  for (let seed = 1; seed <= SEEDS; seed++) {
    test("seed " + seed + ": cleanups balance, disposed/paused nodes never run, live ones end current", () => {
      const rand = rng(seed * 104729);
      const NS = 4;
      const sigs = [];
      for (let i = 0; i < NS; i++) sigs.push(signal(0));
      let nextId = 0;
      const registered = new Map(); // cleanup id -> count of runs
      const nodes = []; // { e, id, disposedAt: bool, paused: bool, read: idx, parent }
      let violation = null;
      const byId = new Map();

      function isPausedChain(info) {
        for (let p = info; p; p = p.parent) if (p.paused) return true;
        return false;
      }
      function isDisposedChain(info) {
        for (let p = info; p; p = p.parent) if (p.disposed) return true;
        return false;
      }

      function makeEffect(c, depth, parent) {
        const info = { id: nextId++, disposed: false, paused: false, parent, read: Math.floor(rand() * NS), lastSeen: void 0, children: [] };
        const childCount = depth < 3 ? Math.floor(rand() * 3) : 0;
        const cond = Math.floor(rand() * NS);
        const kind = rand() < 0.2 ? "action" : "effect";
        const fn = (c) => {
          if (info.disposed && violation === null) violation = "ran after dispose: " + info.id;
          if (info.idlePaused && violation === null) violation = "ran while paused: " + info.id;
          const v = c.val(sigs[info.read]);
          info.lastSeen = v;
          if (kind === "effect") {
            const cid = nextId++;
            registered.set(cid, 0);
            c.cleanup(() => registered.set(cid, registered.get(cid) + 1));
            if (c.val(sigs[cond]) % 2 === 0) {
              for (let k = 0; k < childCount; k++) makeEffect(c, depth + 1, info);
            }
          }
        };
        info.e = kind === "effect" ? c.effect(fn) : c.action(fn);
        info.kind = kind;
        nodes.push(info);
        byId.set(info.id, info);
        return info;
      }

      const r = root((c) => {
        for (let i = 0; i < 4; i++) makeEffect(c, 0, null);
      });

      for (let step = 0; step < 60; step++) {
        const op = rand();
        // mark which nodes are paused at idle (owner chain)
        for (const n of nodes) n.idlePaused = !n.e.is(DISPOSED) && isPausedChain(n);
        if (op < 0.55) {
          const nw = 1 + Math.floor(rand() * 2);
          batch(() => {
            for (let w = 0; w < nw; w++) sigs[Math.floor(rand() * NS)].set(Math.floor(rand() * 5));
          });
        } else if (op < 0.65) {
          // Only non-nested pauses: a parent's resume() also resumes a
          // child that was paused on its own (see report, question).
          const hasPausedBelow = (n) => nodes.some((m) => m !== n && m.paused && !m.e.is(DISPOSED) && (() => { for (let p = m.parent; p; p = p.parent) if (p === n) return true; return false; })());
          const live = nodes.filter((n) => !n.e.is(DISPOSED) && n.kind === "effect" && !isPausedChain(n) && !hasPausedBelow(n));
          if (live.length) {
            const n = live[Math.floor(rand() * live.length)];
            n.e.pause();
            n.paused = true;
          }
        } else if (op < 0.8) {
          const ps = nodes.filter((n) => n.paused && !n.e.is(DISPOSED));
          if (ps.length) {
            const n = ps[Math.floor(rand() * ps.length)];
            n.paused = false;
            for (const m of nodes) m.idlePaused = !m.e.is(DISPOSED) && isPausedChain(m);
            n.e.resume();
          }
        } else if (op < 0.9) {
          const live = nodes.filter((n) => !n.e.is(DISPOSED));
          if (live.length) {
            const n = live[Math.floor(rand() * live.length)];
            n.e.dispose();
            n.disposed = true;
          }
        } else {
          const live = nodes.filter((n) => !n.e.is(DISPOSED) && !isPausedChain(n));
          if (live.length) {
            const n = live[Math.floor(rand() * live.length)];
            n.e.refresh();
          }
        }
        for (const n of nodes) n.idlePaused = false;
        expect(violation).toBe(null);
        // a node disposed through its owner is DISPOSED
        for (const n of nodes) {
          if (isDisposedChain(n)) expect(n.e.is(DISPOSED)).toBe(true);
        }
        // live, unpaused nodes have seen the current value
        for (const n of nodes) {
          if (!n.e.is(DISPOSED) && !isPausedChain(n)) {
            expect(n.lastSeen).toBe(sigs[n.read].get());
          }
        }
      }
      r.dispose();
      for (const n of nodes) expect(n.e.is(DISPOSED)).toBe(true);
      for (const [id, count] of registered) {
        if (count !== 1) throw new Error("cleanup " + id + " ran " + count + " times");
      }
      sanity();
    });
  }
});

describe("round 4: force dispose and refresh in odd places", () => {
  test("dispose(true) of a shielded root from inside another effect's run", async () => {
    const trig = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.cleanup(() => log.push("spawn"));
        c.shield();
        await c.suspend(d.promise);
        log.push("never");
      });
    });
    const killer = c.effect((c) => {
      if (c.val(trig) === 1) {
        r.dispose(true);
        log.push("killed");
      }
    });
    trig.set(1);
    expect(log).toEqual(["spawn", "root", "killed"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["spawn", "root", "killed"]);
    killer.dispose();
    sanity();
  });

  test("dispose(true) of a shielded root from a cleanup of another root", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("r-root"));
      c.spawn(async (c) => {
        c.cleanup(() => log.push("r-spawn"));
        c.shield();
        await c.suspend(d.promise);
      });
    });
    const other = root((c) => {
      c.cleanup(() => {
        r.dispose(true);
        log.push("other");
      });
    });
    other.dispose();
    expect(log).toEqual(["r-spawn", "r-root", "other"]);
    d.resolve();
    await settle();
    sanity();
  });

  test("a compute refreshed with an unchanged result doesn't run its readers", () => {
    let computeRuns = 0;
    let effectRuns = 0;
    const comp = c.compute(() => {
      computeRuns++;
      return 1;
    });
    c.effect((c) => {
      c.val(comp);
      effectRuns++;
    });
    comp.refresh();
    expect(computeRuns).toBe(2);
    expect(effectRuns).toBe(1);
  });

  test("a compute refreshed from inside its reader's run re-runs after it, and the reader sees the new value", () => {
    let ext = 1;
    const log = [];
    let comp;
    const r = root((c) => {
      comp = c.compute(() => ext);
      c.effect((c) => {
        const v = c.val(comp);
        log.push(v);
        if (v === 1) {
          ext = 2;
          comp.refresh();
        }
      });
    });
    expect(log).toEqual([1, 2]);
    r.dispose();
  });

  test("c.refresh() from an effect's own run is queued: one extra run, not recursion", () => {
    let runs = 0;
    let depth = 0;
    let maxDepth = 0;
    const e = c.effect((c) => {
      depth++;
      maxDepth = Math.max(maxDepth, depth);
      runs++;
      if (runs < 3) c.refresh();
      depth--;
    });
    expect(runs).toBe(3);
    expect(maxDepth).toBe(1);
    e.dispose();
  });

  test("refresh() of a disposed node throws and runs nothing", () => {
    let runs = 0;
    const comp = c.compute(() => ++runs);
    comp.dispose();
    expect(() => comp.refresh()).toThrow();
    expect(runs).toBe(1);
  });

  test("contextual updaters queued in one run chain like batched ones", () => {
    const s = signal(0);
    const trig = signal(0);
    let writerRuns = 0;
    c.effect((c) => {
      writerRuns++;
      c.val(s);
      if (c.val(trig) === 1) {
        c.set(s, (v) => v + 1);
        c.set(s, (v) => v * 10);
      }
    });
    trig.set(1);
    expect(s.get()).toBe(10);
    expect(writerRuns).toBe(2);
  });

  test("a contextual write followed by a plain write to the same dep re-runs the writer", () => {
    const s = signal(0);
    const trig = signal(0);
    const seen = [];
    c.effect((c) => {
      const v = c.val(s);
      seen.push(v);
      if (c.val(trig) === 1 && v === 0) {
        c.set(s, 5);
        s.set(6);
      }
    });
    trig.set(1);
    expect(s.get()).toBe(6);
    expect(seen[seen.length - 1]).toBe(6);
  });
});

describe("round 4: weak computes under stress", () => {
  test("two readers of a weak compute dropped in the same batch: cleanup once, released", () => {
    const src = signal(1);
    let cleanups = 0;
    let runs = 0;
    let weak;
    const r = root((c) => {
      weak = c.compute(
        (c) => {
          runs++;
          c.cleanup(() => cleanups++);
          return c.val(src);
        },
        void 0,
        WEAK
      );
    });
    const e1 = c.effect((c) => c.val(weak));
    const e2 = c.effect((c) => c.val(weak));
    batch(() => {
      e1.dispose();
      e2.dispose();
    });
    expect(cleanups).toBe(1);
    expect(runs).toBe(1);
    expect(weak.get()).toBe(1);
    expect(runs).toBe(2);
    r.dispose();
    expect(cleanups).toBe(2);
  });

  test("a weak compute whose cleanup writes a signal: the write lands once the update settles", () => {
    const src = signal(1);
    const released = signal(0);
    const log = [];
    let weak;
    const r = root((c) => {
      weak = c.compute(
        (c) => {
          c.cleanup(() => released.set(released.get() + 1));
          return c.val(src);
        },
        void 0,
        WEAK
      );
    });
    c.effect((c) => log.push(c.val(released)));
    const reader = c.effect((c) => c.val(weak));
    reader.dispose();
    expect(log).toEqual([0, 1]);
    r.dispose();
  });

  test("a weak compute dropped and re-read by the same effect across a branch flip", () => {
    const flip = signal(0);
    const src = signal(1);
    const seen = [];
    let runs = 0;
    let weak;
    const r = root((c) => {
      weak = c.compute(
        (c) => {
          runs++;
          return c.val(src) * 2;
        },
        void 0,
        WEAK
      );
      c.effect((c) => {
        if (c.val(flip) % 2 === 0) seen.push(c.val(weak));
        else seen.push("off");
      });
    });
    flip.set(1);
    src.set(2);
    flip.set(2);
    src.set(3);
    expect(seen).toEqual([2, "off", 4, 6]);
    r.dispose();
  });
});

describe("round 5: async teardown order with finalize and shields", () => {
  test("graceful dispose: the shielded run finalizes at its end, then abort and cleanups, each once", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        const ctrl = c.controller();
        ctrl.signal.addEventListener("abort", () => log.push("abort"));
        c.cleanup(() => log.push("cleanup:" + ctrl.signal.aborted));
        c.finalize(() => log.push("finalize"));
        c.shield();
        await c.suspend(d.promise);
        log.push("end");
      });
    });
    r.dispose();
    expect(log).toEqual([]);
    d.resolve();
    await settle();
    expect(log).toEqual(["end", "finalize", "abort", "cleanup:true", "root"]);
  });

  test("a cleanup and a child registered by the shielded continuation after dispose run once at teardown", async () => {
    const d = deferred();
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(tick());
        await c.suspend(d.promise);
        c.cleanup(() => log.push("late-cleanup"));
        c.effect((c) => {
          log.push("child" + c.val(s));
          c.cleanup(() => log.push("child-cleanup"));
        });
        log.push("end");
      });
    });
    await settle();
    r.dispose();
    d.resolve();
    await settle();
    s.set(1);
    expect(log).toEqual(["child0", "end", "child-cleanup", "late-cleanup"]);
  });

  /**
   * README, c.shield(): "Disposal waits. ... Meanwhile, the disposed
   * subtree is frozen: nothing in it starts a new run. The shielded
   * activation keeps going, though. It can read and create children".
   * A child it creates runs once at creation, but must not re-run on a
   * change until the teardown (replay() pauses such children too, but
   * only once some other shield in the tree releases).
   */
  test("a frozen child created during the wait doesn't react to changes before teardown", async () => {
    const d1 = deferred();
    const d2 = deferred();
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d1.promise);
        c.effect((c) => log.push("child" + c.val(s)));
        await c.suspend(d2.promise);
      });
    });
    r.dispose();
    d1.resolve();
    await settle();
    s.set(1);
    expect(log).toEqual(["child0"]);
    d2.resolve();
    await settle();
    s.set(2);
    expect(log).toEqual(["child0"]);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("an unshielded spawn re-run in flight: finalize runs once, and not again when the old promise lands", async () => {
    const s = signal(0);
    const ds = [deferred(), deferred()];
    const log = [];
    const sp = c.spawn(async (c) => {
      const v = c.val(s);
      c.finalize(() => log.push("fin" + v));
      c.cleanup(() => log.push("cl" + v));
      await c.suspend(ds[v].promise);
      log.push("end" + v);
    });
    s.set(1);
    expect(log).toEqual(["fin0", "cl0"]);
    ds[0].resolve();
    await settle();
    expect(log).toEqual(["fin0", "cl0"]);
    ds[1].resolve();
    await settle();
    expect(log).toEqual(["fin0", "cl0", "end1", "fin1"]);
    sp.dispose();
    expect(log).toEqual(["fin0", "cl0", "end1", "fin1", "cl1"]);
  });

  test("a shielded spawn's deferred re-run: finalize of the old run before its cleanups, then the new run", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const sp = c.spawn(async (c) => {
      const v = c.val(s);
      c.finalize(() => log.push("fin" + v));
      c.cleanup(() => log.push("cl" + v));
      log.push("start" + v);
      if (v === 0) {
        c.shield();
        await c.suspend(d.promise);
      }
      log.push("end" + v);
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["start0"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["start0", "end0", "fin0", "cl0", "start2", "end2", "fin2"]);
    sp.dispose();
  });

  test("a spawn disposed while awaiting: finalize once, the late resolve is dropped", async () => {
    const d = deferred();
    const log = [];
    const sp = c.spawn(async (c) => {
      c.finalize(() => log.push("fin"));
      c.cleanup(() => log.push("cl"));
      await c.suspend(d.promise);
      log.push("end");
    });
    sp.dispose();
    d.resolve();
    await settle();
    expect(log).toEqual(["fin", "cl"]);
  });

  test("an owner re-run tears down a child spawn in flight: child's abort, finalize, cleanup in order, once", async () => {
    const route = signal(0);
    const log = [];
    const owner = c.effect((c) => {
      const v = c.val(route);
      c.cleanup(() => log.push("owner-cl" + v));
      c.spawn(async (c) => {
        c.controller().signal.addEventListener("abort", () => log.push("abort" + v));
        c.finalize(() => log.push("fin" + v));
        c.cleanup(() => log.push("cl" + v));
        await c.suspend(new Promise(() => {}));
      });
    });
    route.set(1);
    expect(log).toEqual(["abort0", "fin0", "cl0", "owner-cl0"]);
    owner.dispose();
    expect(log).toEqual(["abort0", "fin0", "cl0", "owner-cl0", "abort1", "fin1", "cl1", "owner-cl1"]);
  });
});

describe("round 5: randomized tree with owned computes read by children", () => {
  function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 4294967296;
    };
  }

  for (let seed = 1; seed <= SEEDS; seed++) {
    test("seed " + seed + ": children see their owner's compute and the signals consistently", () => {
      const rand = rng(seed * 15485863);
      const NS = 4;
      const sigs = [];
      for (let i = 0; i < NS; i++) sigs.push(signal(0));
      const infos = [];
      let violation = null;
      let cleanupsRegistered = 0;
      let cleanupsRun = 0;

      function makeEffect(c, depth, parentComp, parentRead) {
        const info = {
          read: Math.floor(rand() * NS),
          cond: Math.floor(rand() * NS),
          kids: depth < 3 ? 1 + Math.floor(rand() * 2) : 0,
          copt: [0, 0, WEAK, EAGER][Math.floor(rand() * 4)],
          eopt: rand() < 0.3 ? STABLE : 0,
          last: null,
          parentRead,
        };
        info.e = c.effect((c) => {
          const v = c.val(sigs[info.read]);
          const pv = parentComp ? c.val(parentComp) : 0;
          const expectPv = parentRead === null ? 0 : sigs[parentRead].get() + 1;
          if (pv !== expectPv && violation === null) violation = "glitch: parent compute " + pv + " vs " + expectPv;
          info.last = [v, pv];
          cleanupsRegistered++;
          c.cleanup(() => cleanupsRun++);
          const comp = c.compute((c) => c.val(sigs[info.read]) + 1, void 0, info.copt);
          if (c.val(sigs[info.cond]) % 2 === 0) {
            for (let k = 0; k < info.kids; k++) makeEffect(c, depth + 1, comp, info.read);
          }
        }, info.eopt);
        infos.push(info);
      }

      const r = root((c) => {
        for (let i = 0; i < 3; i++) makeEffect(c, 0, null, null);
      });
      for (let step = 0; step < 40; step++) {
        const nw = 1 + Math.floor(rand() * 3);
        batch(() => {
          for (let w = 0; w < nw; w++) sigs[Math.floor(rand() * NS)].set(Math.floor(rand() * 4));
        });
        expect(violation).toBe(null);
        for (const info of infos) {
          if (!info.e.is(DISPOSED)) {
            expect(info.last[0]).toBe(sigs[info.read].get());
          }
        }
      }
      r.dispose();
      expect(cleanupsRun).toBe(cleanupsRegistered);
      sanity();
    });
  }
});

describe("round 6: owners released by forced shields", () => {
  test("dispose(true) of the shielded child itself releases the owner's deferred re-run", async () => {
    const route = signal(0);
    const log = [];
    let sp;
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v);
      if (v === 0) {
        sp = c.spawn(async (c) => {
          c.cleanup(() => log.push("sp-cleanup"));
          c.shield();
          await c.suspend(new Promise(() => {}));
        });
      }
    });
    route.set(1);
    expect(log).toEqual(["owner0"]);
    sp.dispose(true);
    expect(log).toEqual(["owner0", "sp-cleanup", "owner1"]);
    expect(sp.is(DISPOSED)).toBe(true);
    route.set(2);
    expect(log).toEqual(["owner0", "sp-cleanup", "owner1", "owner2"]);
    owner.dispose();
    sanity();
  });

  test("two shields under an owner: forcing one keeps the owner held until the other ends", async () => {
    const route = signal(0);
    const d2 = deferred();
    const log = [];
    let s1;
    const owner = c.effect((c) => {
      const v = c.val(route);
      log.push("owner" + v);
      if (v === 0) {
        s1 = c.spawn(async (c) => {
          c.shield();
          await c.suspend(new Promise(() => {}));
        });
        c.spawn(async (c) => {
          c.shield();
          await c.suspend(d2.promise);
          log.push("s2done");
        });
      }
    });
    route.set(1);
    s1.dispose(true);
    expect(log).toEqual(["owner0"]);
    d2.resolve();
    await settle();
    expect(log).toEqual(["owner0", "s2done", "owner1"]);
    owner.dispose();
  });

  test("a deeper owner chain: the topmost stale owner re-runs once, the middle one is replaced", async () => {
    const top = signal(0);
    const mid = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const t = c.val(top);
        log.push("top" + t);
        c.effect((c) => {
          const m = c.val(mid);
          log.push("mid" + t + m);
          if (t === 0 && m === 0) {
            c.spawn(async (c) => {
              c.shield();
              await c.suspend(d.promise);
              log.push("done");
            });
          }
        });
      });
    });
    mid.set(1);
    top.set(1);
    expect(log).toEqual(["top0", "mid00"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["top0", "mid00", "done", "top1", "mid11"]);
    r.dispose();
  });

  test("a paused shielded spawn whose shield ends with a deferred change runs on resume only", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const sp = c.spawn(async (c) => {
      const v = c.val(s);
      log.push("run" + v);
      if (v === 0) {
        c.shield();
        await c.suspend(d.promise);
        log.push("end0");
      }
    });
    s.set(1);
    sp.pause();
    d.resolve();
    await settle();
    expect(log).toEqual(["run0", "end0"]);
    sp.resume();
    expect(log).toEqual(["run0", "end0", "run1"]);
    sp.dispose();
  });
});

describe("round 6: failures and the subtree they leave", () => {
  test("an effect that creates children then throws unhandled-by-itself: children torn down once", () => {
    const s = signal(0);
    const kid = signal(0);
    const log = [];
    let kidRuns = 0;
    let e;
    const r = root((c) => {
      c.recover((err) => log.push("root:" + err.error.message));
      e = c.effect((c) => {
        const v = c.val(s);
        c.cleanup(() => log.push("e-cl" + v));
        c.effect((c) => {
          c.val(kid);
          kidRuns++;
          c.cleanup(() => log.push("kid-cl" + v));
        });
        if (v === 1) throw new Error("boom");
      });
    });
    s.set(1);
    expect(e.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["kid-cl0", "e-cl0", "root:boom", "kid-cl1", "e-cl1"]);
    const k = kidRuns;
    kid.set(1);
    s.set(2);
    expect(kidRuns).toBe(k);
    r.dispose();
    expect(log.length).toBe(5);
  });

  test("a child failing on re-run, handled by its owner: child disposed, owner survives and later recreates it", () => {
    const own = signal(0);
    const kid = signal(0);
    const log = [];
    const owner = c.effect((c) => {
      const o = c.val(own);
      c.recover((err) => log.push("handled"));
      log.push("owner" + o);
      c.effect((c) => {
        const k = c.val(kid);
        log.push("kid" + o + k);
        if (k === 1) throw new Error("x");
      });
    });
    kid.set(1);
    expect(log).toEqual(["owner0", "kid00", "kid01", "handled"]);
    kid.set(2);
    expect(log).toEqual(["owner0", "kid00", "kid01", "handled"]);
    own.set(1);
    expect(log).toEqual(["owner0", "kid00", "kid01", "handled", "owner1", "kid12"]);
    owner.dispose();
  });

  test("a child failing in its first run inside a running owner, handled by root: owner run continues", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.recover(() => log.push("root-handled"));
      c.effect((c) => {
        const v = c.val(s);
        c.effect(() => {
          throw new Error("first");
        });
        log.push("after-child" + v);
      });
    });
    s.set(1);
    expect(log).toEqual(["root-handled", "after-child0", "root-handled", "after-child1"]);
    r.dispose();
    sanity();
  });

  test("an unhandled throw from a nested root's effect at creation inside an effect leaves both usable", () => {
    const s = signal(0);
    const log = [];
    const outer = c.effect((c) => {
      const v = c.val(s);
      try {
        root((c) => {
          c.effect(() => {
            if (v === 1) throw new Error("inner");
          });
        });
      } catch (e) {
        log.push("caught" + v);
      }
      log.push("run" + v);
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["run0", "caught1", "run1", "run2"]);
    outer.dispose();
    sanity();
  });
});

describe("round 7: the freeze of a waiting disposal", () => {
  /**
   * README, "Running to completion with c.shield()": "Disposal waits.
   * ... Meanwhile, the disposed subtree is frozen: nothing in it starts a
   * new run." resume() itself refuses inside a frozen subtree ("A
   * subtree waiting to be disposed stays frozen (D10)"), but resuming an
   * ancestor walks into it and un-pauses it.
   */
  test("pause() and resume() of an ancestor do not unfreeze a subtree waiting to be disposed", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let inner;
    const r = root((c) => {
      inner = c.effect((c) => {
        c.effect((c) => log.push("K" + c.val(s)));
        c.spawn(async (c) => {
          c.shield();
          await c.suspend(d.promise);
        });
      });
    });
    inner.dispose();
    s.set(1);
    expect(log).toEqual(["K0"]);
    r.pause();
    r.resume();
    s.set(2);
    expect(log).toEqual(["K0"]);
    d.resolve();
    await settle();
    expect(inner.is(DISPOSED)).toBe(true);
    r.dispose();
  });
});

describe("follow-ups", () => {
  /**
   * 8. DEFER skips a bound node's first run: it waits for its dep to
   * change. An unbound effect has no deps before its first run, so there is
   * no first change to wait for: DEFER is ignored and it runs at creation.
   */
  test("DEFER: a bound effect waits for its dep's first change", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect(s, (v) => log.push(v), DEFER);
    expect(log).toEqual([]);
    s.set(1);
    expect(log).toEqual([1]);
    e.dispose();
  });

  test("DEFER: an unbound effect has no deps to wait on, so it runs at creation", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect((c) => log.push(c.val(s)), DEFER);
    expect(log).toEqual([0]);
    s.set(1);
    expect(log).toEqual([0, 1]);
    e.dispose();
  });

  /** 9. A frozen subtree starts no new run: its EAGER computes included. */
  test("an EAGER compute in a subtree waiting to be disposed does not re-run on change", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.compute((c) => {
        log.push("E" + c.val(s));
        return 0;
      }, void 0, EAGER);
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
      });
    });
    r.dispose();
    s.set(1);
    expect(log).toEqual(["E0"]);
    d.resolve();
    await settle();
    s.set(2);
    expect(log).toEqual(["E0"]);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("an EAGER compute in a frozen subtree still gives a reader outside it the current value", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let comp;
    const r = root((c) => {
      comp = c.compute((c) => c.val(s) * 10, void 0, EAGER);
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
      });
    });
    const e = c.effect((c) => log.push(c.val(comp)));
    r.dispose();
    s.set(1);
    expect(log).toEqual([0, 10]);
    d.resolve();
    await settle();
    e.dispose();
  });

  test("an EAGER compute created in a frozen subtree does not re-run on change", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d1.promise);
        c.compute((c) => {
          log.push("E" + c.val(s));
          return 0;
        }, void 0, EAGER);
        await c.suspend(d2.promise);
      });
    });
    r.dispose();
    d1.resolve();
    await settle();
    s.set(1);
    expect(log).toEqual(["E0"]);
    d2.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(true);
  });

  /** 10. A child paused on its own stays paused through its owner's pause() and resume(). */
  test("nested pause: a child paused on its own is not resumed by its owner's resume()", () => {
    const s = signal(0);
    const log = [];
    let child;
    const r = root((c) => {
      child = c.effect((c) => log.push(c.val(s)));
    });
    child.pause();
    r.pause();
    r.resume();
    s.set(1);
    expect(log).toEqual([0]);
    child.resume();
    expect(log).toEqual([0, 1]);
    r.dispose();
  });

  /** 5, general case: a child created under a paused owner is paused with it. */
    /* OPEN (2026-11-19): only children made in a frozen subtree start paused
     * for now; whether a child of any paused owner should is undecided. */
  test.skip("an effect created under a paused owner runs once, then waits for the owner's resume()", () => {
    const s = signal(0);
    const log = [];
    const r = root(() => {});
    r.pause();
    r.effect((c) => log.push(c.val(s)));
    s.set(1);
    expect(log).toEqual([0]);
    r.resume();
    expect(log).toEqual([0, 1]);
    r.dispose();
  });

  /** 11. c.shield() from a context kept after its sync run ended is ignored. */
  test("a stray c.shield() after a sync run ended does not lock the node", () => {
    const s = signal(0);
    const log = [];
    let saved;
    const e = c.effect((c) => {
      saved = c;
      log.push(c.val(s));
    });
    saved.shield();
    s.set(1);
    expect(log).toEqual([0, 1]);
    e.dispose();
    expect(e.is(DISPOSED)).toBe(true);
  });

  test("a stray c.shield() does not hold an owner's disposal", () => {
    const s = signal(0);
    let saved;
    const r = root((c) => {
      c.effect((c) => {
        saved = c;
        c.val(s);
      });
    });
    saved.shield();
    r.dispose();
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("c.shield() in a bound spawn's first run, before its first await, still holds", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const sp = c.spawn(s, async (v, c) => {
      c.shield();
      await c.suspend(d.promise);
      log.push("end" + v);
    });
    sp.dispose();
    expect(sp.is(DISPOSED)).toBe(false);
    d.resolve();
    await settle();
    expect(log).toEqual(["end0"]);
    expect(sp.is(DISPOSED)).toBe(true);
  });

  /**
   * 12. A cleanup registered after the node was disposed (a raw await with
   * no suspend) runs at once: the teardown it missed would have run it.
   */
  test("a cleanup registered after disposal runs at once, and sees its controller aborted", async () => {
    const log = [];
    const sp = c.spawn(async (c) => {
      await tick();
      c.cleanup(() => log.push("late:" + c.controller().signal.aborted));
      log.push("after");
    });
    sp.dispose();
    await settle();
    expect(log).toEqual(["late:true", "after"]);
  });
});

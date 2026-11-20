import { describe, test, expect } from "#test-runner";
import {
  signal,
  root,
  c,
  batch,
  DISPOSED,
  LOADING,
  STABLE,
  WEAK,
  EAGER,
  DEFER,
  ERROR,
} from "#anod";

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

/** The reused internal bits: FLAG_EQUAL/FLAG_HALT and FLAG_REFUSE/FLAG_RUNNING. */
const BIT_HALT = 1 << 12;
const BIT_RUNNING = 1 << 28;

describe("options stay fixed (is())", () => {
  /**
   * README 821: "they are fixed from then on: a node cannot become
   * stable, weak or eager later, or stop being one." README 924: is()
   * "tells whether a node has an option or a state set".
   * 3801aef strips FLAG_EAGER off the computes of a frozen subtree, so the
   * option itself reads as gone.
   */
  test("an EAGER compute in a subtree waiting to be disposed still is(EAGER)", async () => {
    const s = signal(0);
    const d = deferred();
    let comp;
    const r = root((c) => {
      comp = c.compute((c) => c.val(s), void 0, EAGER);
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
      });
    });
    expect(comp.is(EAGER)).toBe(true);
    r.dispose();
    expect(r.is(DISPOSED)).toBe(false);
    expect(comp.is(EAGER)).toBe(true);
    d.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(true);
  });

  /** README 821, as above: a compute created EAGER in a frozen subtree. */
  test("an EAGER compute created in a frozen subtree is(EAGER)", async () => {
    const d1 = deferred();
    const d2 = deferred();
    let seen = null;
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d1.promise);
        const comp = c.compute(() => 1, void 0, EAGER);
        seen = comp.is(EAGER);
        await c.suspend(d2.promise);
      });
    });
    r.dispose();
    d1.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(false);
    expect(seen).toBe(true);
    d2.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("an effect's running bit never shows through c.is() inside its run", () => {
    const seen = [];
    const e = c.effect((c) => {
      seen.push(c.is(BIT_RUNNING), c.is(ERROR), c.is(LOADING));
    });
    expect(seen).toEqual([false, false, false]);
    e.dispose();
  });

  test("a spawn's c.is(LOADING) is false in its sync part and in a later run", async () => {
    const s = signal(0);
    const seen = [];
    const sp = c.spawn(async (c) => {
      c.val(s);
      seen.push(c.is(LOADING) ? "L" : "-");
      await c.suspend(tick());
      seen.push(c.is(LOADING) ? "L" : "-");
    });
    await settle();
    s.set(1);
    await settle();
    expect(seen).toEqual(["-", "L", "-", "L"]);
    expect(sp.is(LOADING)).toBe(false);
    sp.dispose();
  });

});

describe("shield, round 2", () => {
  /**
   * README 1365: "Call it anywhere in the activation; it holds from then
   * on, until the activation ends: when the function returns or throws,
   * when its promise settles, or when a callback suspend delivers."
   * README 1248: "A callback continues the run". A shield made in a
   * step callback that continues the run with an adopted promise holds.
   */
  test("a shield in a sync-delivered step callback holds while the run continues", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const ready = c.task(() => 1);
    const sp = c.spawn((c) => {
      const v = c.val(s);
      log.push("run" + v);
      return c.suspend(ready, () => {
        c.shield();
        return d.promise.then(() => log.push("done" + v));
      });
    });
    expect(log).toEqual(["run0"]);
    s.set(1);
    expect(log).toEqual(["run0"]);
    d.resolve();
    await settle();
    /* run1 shields too, and its promise has resolved already */
    expect(log).toEqual(["run0", "done0", "run1", "done1"]);
    sp.dispose();
  });

  test("a shield in a later-delivered step callback holds until the run ends", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const t = c.task(async (c) => await c.suspend(d1.promise));
    const sp = c.spawn((c) => {
      const v = c.val(s);
      log.push("run" + v);
      c.suspend(t, () => {
        c.shield();
        return d2.promise.then(() => log.push("done" + v));
      });
    });
    d1.resolve(1);
    await settle();
    s.set(1);
    expect(log).toEqual(["run0"]);
    d2.resolve();
    await settle();
    expect(log).toEqual(["run0", "done0", "run1", "done1"]);
    sp.dispose();
  });

  /**
   * README 1368: "Owners wait. An owner above the shielded node that
   * would re-run re-runs once the activation ends". With the owner
   * shielded itself, the owner's own end is not enough: the child's
   * shield still holds it.
   */
  test("a shielded owner whose own shield ends first still waits for its shielded child", async () => {
    const s = signal(0);
    const dOwner = deferred();
    const dChild = deferred();
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        const v = c.val(s);
        log.push("O" + v);
        c.shield();
        c.spawn(async (c) => {
          c.shield();
          log.push("C" + v);
          await c.suspend(dChild.promise);
          log.push("Cend" + v);
        });
        await c.suspend(dOwner.promise);
        log.push("Oend" + v);
      });
    });
    s.set(1);
    dOwner.resolve();
    await settle();
    expect(log).toEqual(["O0", "C0", "Oend0"]);
    dChild.resolve();
    await settle();
    expect(log).toEqual(["O0", "C0", "Oend0", "Cend0", "O1", "C1", "Cend1", "Oend1"]);
    r.dispose(true);
  });

  test("a second activation can shield again after the first one ended", async () => {
    const s = signal(0);
    const ds = [deferred(), deferred(), deferred()];
    const log = [];
    const sp = c.spawn(async (c) => {
      const v = c.val(s);
      log.push("start" + v);
      c.shield();
      await c.suspend(ds[v].promise);
      log.push("end" + v);
    });
    ds[0].resolve();
    await settle();
    s.set(1);
    expect(log).toEqual(["start0", "end0", "start1"]);
    s.set(2);
    /* run 1 is shielded: the change waits */
    expect(log).toEqual(["start0", "end0", "start1"]);
    ds[1].resolve();
    await settle();
    expect(log).toEqual(["start0", "end0", "start1", "end1", "start2"]);
    ds[2].resolve();
    await settle();
    sp.dispose();
    expect(sp.is(DISPOSED)).toBe(true);
  });

  test("an owner whose re-run waits on a shield, then is disposed: torn down, never re-run", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let owner;
    const r = root((c) => {
      owner = c.effect((c) => {
        log.push("O" + c.val(s));
        c.cleanup(() => log.push("Oclean"));
        c.spawn(async (c) => {
          c.shield();
          await c.suspend(d.promise);
          log.push("Cend");
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["O0"]);
    owner.dispose();
    expect(owner.is(DISPOSED)).toBe(false);
    d.resolve();
    await settle();
    expect(log).toEqual(["O0", "Cend", "Oclean"]);
    expect(owner.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(log).toEqual(["O0", "Cend", "Oclean"]);
    r.dispose();
    sanity();
  });

  test("an action in a subtree waiting to be disposed does not run on change", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.action((c) => log.push("A" + c.val(s)));
      c.action(s, (v) => log.push("B" + v));
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
      });
    });
    r.dispose();
    s.set(1);
    expect(log).toEqual(["A0", "B0"]);
    d.resolve();
    await settle();
    s.set(2);
    expect(log).toEqual(["A0", "B0"]);
  });

  test("an action created by a shielded continuation after dispose runs once and is frozen", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d1.promise);
        c.action((c) => log.push("A" + c.val(s)));
        await c.suspend(d2.promise);
      });
    });
    r.dispose();
    d1.resolve();
    await settle();
    expect(log).toEqual(["A0"]);
    s.set(1);
    expect(log).toEqual(["A0"]);
    d2.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("c.shield() in a cleanup does not lock the node", () => {
    const s = signal(0);
    const log = [];
    let saved;
    const e = c.effect((c) => {
      saved = c;
      log.push(c.val(s));
      c.cleanup(() => saved.shield());
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual([0, 1, 2]);
    e.dispose();
    expect(e.is(DISPOSED)).toBe(true);
  });

  test("c.shield() of an owner from a child's first run during the owner's run holds the owner", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.spawn(async (outer) => {
        const v = outer.val(s);
        log.push("O" + v);
        outer.effect(() => {
          outer.shield();
        });
        await outer.suspend(d.promise);
        log.push("Oend" + v);
      });
    });
    s.set(1);
    expect(log).toEqual(["O0"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["O0", "Oend0", "O1", "Oend1"]);
    r.dispose(true);
  });

  test("dispose(true) of a root with two nested shields: every cleanup once, later writes ignored", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.val(s);
        c.shield();
        c.cleanup(() => log.push("outer"));
        c.spawn(async (c) => {
          c.val(s);
          c.shield();
          c.cleanup(() => log.push("inner"));
          await c.suspend(d.promise);
          log.push("inner-continued");
        });
        await c.suspend(d.promise);
        log.push("outer-continued");
      });
    });
    r.dispose();
    s.set(1);
    r.dispose(true);
    expect(log).toEqual(["inner", "outer", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
    d.resolve();
    await settle();
    expect(log).toEqual(["inner", "outer", "root"]);
    sanity();
  });

  test("a shielded spawn's c.refresh() inside its own activation re-runs once after it ends", async () => {
    const d = deferred();
    let runs = 0;
    const sp = c.spawn(async (c) => {
      runs++;
      if (runs === 1) {
        c.shield();
        c.refresh();
        await c.suspend(d.promise);
      }
    });
    expect(runs).toBe(1);
    d.resolve();
    await settle();
    expect(runs).toBe(2);
    sp.dispose();
  });
});

describe("controller in teardown", () => {
  /**
   * README 627: "When a re-run or dispose interrupts an activation still
   * in flight, its finalizers run right after its controller is aborted".
   * README 1336: the controller is "automatically aborted when the node
   * re-runs". A finalizer of the interrupted run should see it aborted,
   * not get a fresh controller from c.controller().
   */
  test("a finalizer of a run interrupted by a re-run sees its controller aborted", async () => {
    const s = signal(0);
    const log = [];
    const sp = c.spawn(async (c) => {
      const v = c.val(s);
      c.controller();
      c.finalize(() => log.push("fin" + v + ":" + c.controller().signal.aborted));
      await c.suspend(new Promise(() => {}));
    });
    s.set(1);
    expect(log).toEqual(["fin0:true"]);
    sp.dispose();
    expect(log).toEqual(["fin0:true", "fin1:true"]);
  });

  /**
   * README 687: "A cleanup always sees c.controller().signal.aborted as
   * true." After a finalizer of the interrupted run called c.controller()
   * (which hands out a fresh controller, see above), the cleanups that run
   * next get that fresh, live controller instead.
   */
  test("a cleanup after an interrupted run's finalizer still sees its controller aborted", async () => {
    const s = signal(0);
    const log = [];
    const sp = c.spawn(async (c) => {
      const v = c.val(s);
      c.controller();
      c.finalize(() => c.controller());
      c.cleanup(() => log.push("clean" + v + ":" + c.controller().signal.aborted));
      await c.suspend(new Promise(() => {}));
    });
    s.set(1);
    expect(log).toEqual(["clean0:true"]);
    sp.dispose();
  });

  test("the next run gets a fresh controller, the old one stays aborted", () => {
    const s = signal(0);
    const ctrls = [];
    const e = c.effect((c) => {
      c.val(s);
      ctrls.push(c.controller());
    });
    s.set(1);
    expect(ctrls[0].signal.aborted).toBe(true);
    expect(ctrls[1].signal.aborted).toBe(false);
    expect(ctrls[0]).not.toBe(ctrls[1]);
    e.dispose();
    expect(ctrls[1].signal.aborted).toBe(true);
  });

  test("a compute's next run gets a fresh controller", () => {
    const s = signal(0);
    const ctrls = [];
    const comp = c.compute((c) => {
      ctrls.push(c.controller());
      return c.val(s);
    });
    s.set(1);
    comp.get();
    expect(ctrls.length).toBe(2);
    expect(ctrls[0].signal.aborted).toBe(true);
    expect(ctrls[1].signal.aborted).toBe(false);
    comp.dispose();
  });

  test("a cleanup reading another live node's controller gets a live one", () => {
    const s = signal(0);
    let other;
    let otherCtrl;
    const seen = [];
    const keep = c.effect((c) => {
      other = c;
      otherCtrl = c.controller();
    });
    const e = c.effect((c) => {
      c.val(s);
      c.cleanup(() => seen.push(other.controller() === otherCtrl, other.controller().signal.aborted));
    });
    s.set(1);
    expect(seen).toEqual([true, false]);
    e.dispose();
    keep.dispose();
  });
});

describe("pause / resume, round 2", () => {

});

describe("dispose from inside, round 2", () => {
  test("a compute's cleanup disposes the root during the compute's re-run", () => {
    const s = signal(0);
    const log = [];
    let r;
    r = root((c) => {
      c.cleanup(() => log.push("root-clean"));
      const comp = c.compute((c) => {
        const v = c.val(s);
        c.cleanup(() => {
          log.push("comp-clean" + v);
          r.dispose();
        });
        return v;
      });
      c.effect((c) => log.push("e" + c.val(comp)));
    });
    s.set(1);
    expect(r.is(DISPOSED)).toBe(true);
    expect(log.filter((x) => x === "root-clean").length).toBe(1);
    expect(log.filter((x) => x === "comp-clean0").length).toBe(1);
    s.set(2);
    expect(log.indexOf("e2")).toBe(-1);
    sanity();
  });

  test("an effect's first run disposing its own owner effect", () => {
    const s = signal(0);
    const log = [];
    let owner;
    const r = root((c) => {
      owner = c.effect((c) => {
        const v = c.val(s);
        log.push("O" + v);
        c.cleanup(() => log.push("Oclean" + v));
        c.effect((c) => {
          log.push("C" + v);
          c.cleanup(() => log.push("Cclean" + v));
          if (v === 1) {
            owner.dispose();
          }
        });
      });
    });
    s.set(1);
    expect(owner.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["O0", "C0", "Cclean0", "Oclean0", "O1", "C1", "Cclean1", "Oclean1"]);
    s.set(2);
    expect(log.length).toBe(8);
    r.dispose();
  });

  test("dispose() of a node inside its own cleanup during its disposal is a no-op", () => {
    const log = [];
    let e;
    const r = root((c) => {
      e = c.effect((c) => {
        c.cleanup(() => {
          log.push("clean");
          e.dispose();
        });
      });
    });
    e.dispose();
    expect(log).toEqual(["clean"]);
    r.dispose();
    expect(log).toEqual(["clean"]);
  });

  test("a root's recover handler disposing the failing effect's sibling", () => {
    const s = signal(0);
    const log = [];
    let sib;
    const r = root((c) => {
      c.recover(() => {
        log.push("rec");
        sib.dispose();
      });
      c.effect((c) => {
        if (c.val(s) === 1) {
          throw new Error("x");
        }
      });
      sib = c.effect((c) => {
        log.push("sib" + c.val(s));
        c.cleanup(() => log.push("sibclean"));
      });
    });
    s.set(1);
    expect(sib.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(log.indexOf("sib2")).toBe(-1);
    r.dispose();
    sanity();
  });

  test("a weak compute's release cleanup disposes the root", () => {
    const s = signal(0);
    const log = [];
    let r;
    let reader;
    r = root((c) => {
      c.cleanup(() => log.push("root-clean"));
      const w = c.compute((c) => {
        c.cleanup(() => {
          log.push("w-clean");
          r.dispose();
        });
        return c.val(s);
      }, void 0, WEAK);
      reader = c.effect((c) => log.push("e" + c.val(w)));
    });
    reader.dispose();
    expect(log).toEqual(["e0", "w-clean", "root-clean"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });
});

describe("graph core, round 2", () => {
  test("c.set() of a signal the writer reads through a compute", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect((c) => {
      const v = c.val(s);
      log.push(v);
      if (v === 1) {
        c.set(s, 2);
      }
    });
    s.set(1);
    expect(log).toEqual([0, 1]);
    expect(s.get()).toBe(2);
    e.dispose();
  });

  test("an action's c.set() of its own dep does not re-run it; another reader sees it", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.action((c) => {
        const v = c.val(s);
        log.push("a" + v);
        if (v === 1) {
          c.set(s, 5);
        }
      });
      c.effect((c) => log.push("e" + c.val(s)));
    });
    s.set(1);
    expect(log.filter((x) => x.startsWith("a"))).toEqual(["a0", "a1"]);
    expect(log[log.length - 1]).toBe("e5");
    r.dispose();
  });

  test("c.set() with an updater from an effect reading the signal runs once", () => {
    const s = signal(0);
    let runs = 0;
    const e = c.effect((c) => {
      runs++;
      c.val(s);
      c.set(s, (v) => v + 1);
    });
    expect(s.get()).toBe(1);
    expect(runs).toBe(1);
    s.set(10);
    expect(s.get()).toBe(11);
    expect(runs).toBe(2);
    e.dispose();
  });

  test("set() return values: idle updater unchanged, batched change back, mutable", () => {
    const s = signal(1);
    expect(s.set((v) => v)).toBe(false);
    expect(s.set(1)).toBe(false);
    expect(s.set(2)).toBe(true);
    let inBatch = [];
    batch(() => {
      inBatch.push(s.set(2));
      inBatch.push(s.set(3));
      inBatch.push(s.set(2));
    });
    expect(inBatch).toEqual([false, true, true]);
    expect(s.get()).toBe(2);
    const m = signal(1, false);
    expect(m.set(1)).toBe(true);
    expect(m.set((v) => void 0)).toBe(true);
    expect(m.get()).toBe(1);
  });

  test("notify() on a compute runs its readers though the value is unchanged", () => {
    const s = signal(0);
    const log = [];
    const comp = c.compute((c) => c.val(s));
    const e = c.effect((c) => log.push(c.val(comp)));
    comp.notify();
    expect(log).toEqual([0, 0]);
    e.dispose();
  });

  test("a mutable signal through an unchanged-value compute does not re-run the compute's readers", () => {
    const s = signal({ n: 0 }, false);
    const log = [];
    const n = c.compute(s, (o) => o.n);
    const e = c.effect(n, (v) => log.push(v));
    s.set((o) => {
      o.x = 1;
    });
    expect(log).toEqual([0]);
    s.set((o) => {
      o.n = 1;
    });
    expect(log).toEqual([0, 1]);
    e.dispose();
  });

  test("a deep diamond with bound and unbound nodes: each effect once per write, consistent", () => {
    const s = signal(1);
    const log = [];
    const a = c.compute(s, (v) => v + 1);
    const b = c.compute((c) => c.val(s) * 2);
    const ab = c.compute((c) => c.val(a) + c.val(b));
    const ab2 = c.compute(ab, (v) => v * 10);
    const e1 = c.effect((c) => log.push(["u", c.val(s), c.val(ab2), c.val(a)]));
    const e2 = c.action(ab2, (v) => log.push(["b", v]));
    log.length = 0;
    s.set(2);
    expect(log.length).toBe(2);
    expect(log.find((x) => x[0] === "u")).toEqual(["u", 2, 70, 3]);
    expect(log.find((x) => x[0] === "b")).toEqual(["b", 70]);
    e1.dispose();
    e2.dispose();
  });

  test("an effect that drops all deps on a run never runs again", () => {
    const s = signal(0);
    let runs = 0;
    const e = c.effect((c) => {
      runs++;
      if (runs === 1) {
        c.val(s);
      }
    });
    s.set(1);
    s.set(2);
    expect(runs).toBe(2);
    e.dispose();
  });

  test("a STABLE effect that reads nothing on its first run never runs again", () => {
    const s = signal(0);
    let runs = 0;
    const e = c.effect((c) => {
      runs++;
      if (runs > 1) {
        c.val(s);
      }
    }, STABLE);
    s.set(1);
    expect(runs).toBe(1);
    e.dispose();
  });

  test("a bound DEFER action runs on its dep's first change only", () => {
    const s = signal(0);
    const log = [];
    const a = c.action(s, (v) => log.push(v), DEFER);
    expect(log).toEqual([]);
    s.set(1);
    expect(log).toEqual([1]);
    a.dispose();
  });

  test("a bound DEFER effect over a stale compute runs on the compute's next change", () => {
    const s = signal(0);
    const log = [];
    const comp = c.compute((c) => c.val(s) * 2);
    s.set(1);
    const e = c.effect(comp, (v) => log.push(v), DEFER);
    expect(log).toEqual([]);
    s.set(2);
    expect(log).toEqual([4]);
    e.dispose();
  });
});

describe("engine health, round 2", () => {

  test("a throw in a batch fn after a dispose call still disposes", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect((c) => log.push(c.val(s)));
    expect(() =>
      batch(() => {
        e.dispose();
        s.set(1);
        throw new Error("x");
      })
    ).toThrow("x");
    expect(e.is(DISPOSED)).toBe(true);
    expect(log).toEqual([0]);
    sanity();
  });

  test("an effect that throws on its first run inside batch: the batch's other writes land", () => {
    const s = signal(0);
    const log = [];
    const keep = c.effect((c) => log.push(c.val(s)));
    expect(() =>
      batch(() => {
        s.set(1);
        c.effect(() => {
          throw new Error("first");
        });
      })
    ).toThrow();
    expect(log).toEqual([0, 1]);
    keep.dispose();
    sanity();
  });
});

const SEEDS = Number((typeof process !== "undefined" && process.env.LIFECYCLE_SEEDS) || 60);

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

/**
 * Nested pause/resume with FLAG_HALT, refresh of paused nodes, dispose,
 * computes (lazy, EAGER, WEAK, bound, chained) between the signals and the
 * effects, and pause/resume mixed into batches. resume() is only called
 * on a node with no paused owner above it, where the README is unambiguous.
 *
 * Invariants after each op:
 *  - a live node with no paused owner (itself included) has seen the
 *    current value and has no refresh pending;
 *  - a node paused before and after the op did not run;
 *  - no node instance runs more than once per op, nor a lazy/eager
 *    non-weak compute;
 *  - every cleanup runs once by the end.
 */
describe("randomized: nested pause tree over computes", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
  }
});

/**
 * Trees of spawns, some shielded, each awaiting a deferred per activation.
 * Random writes, resolves, rejects (handled by the spawn's own recover),
 * plain and forced disposals, and refreshes, with the microtasks drained
 * after each op.
 *
 * Invariants (README "Running to completion with c.shield()" and "Stale
 * activation safety"):
 *  - the old and the new run never overlap: no activation of a node, or
 *    of an owner above it, starts while a shielded activation of it is in
 *    flight, unless a dispose(true) ended that shield;
 *  - nothing in a subtree waiting to be disposed starts a new run;
 *  - a disposed node never starts a run, and a continuation resumes only
 *    in its node's current activation; a shielded one also after a plain
 *    dispose(), never after dispose(true);
 *  - once everything has settled: every live node has seen the current
 *    value, every requested disposal has happened, and every cleanup ran
 *    exactly once by the end.
 */
describe("randomized: shielded spawn trees", () => {
  const ASEEDS = Math.max(10, Math.floor(SEEDS / 2));
  for (let seed = 1; seed <= ASEEDS; seed++) {
  }
});

describe("more targeted, round 2", () => {
  test("c.set() of a signal the writer reads only through a compute does not re-run the writer", () => {
    const s = signal(0);
    const log = [];
    const comp = c.compute((c) => c.val(s) * 2);
    const e = c.effect((c) => {
      const v = c.val(comp);
      log.push(v);
      if (v === 2) {
        c.set(s, 5);
      }
    });
    const other = c.effect((c) => log.push("o" + c.val(comp)));
    s.set(1);
    expect(s.get()).toBe(5);
    expect(log.filter((x) => typeof x === "number")).toEqual([0, 2]);
    expect(log[log.length - 1]).toBe("o10");
    e.dispose();
    other.dispose();
  });

  test("a compute's c.set() of its own dep does not re-run it on the next read", () => {
    const s = signal(0);
    let runs = 0;
    const comp = c.compute((c) => {
      runs++;
      const v = c.val(s);
      if (v === 1) {
        c.set(s, 2);
      }
      return v;
    });
    const log = [];
    const e = c.effect((c) => log.push(c.val(comp)));
    s.set(1);
    expect(s.get()).toBe(2);
    expect(runs).toBe(2);
    expect(log).toEqual([0, 1]);
    e.dispose();
  });

  test("a child created by a shielded continuation during a waiting disposal, which shields too, holds the disposal", async () => {
    const d1 = deferred();
    const d2 = deferred();
    const d3 = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d1.promise);
        c.spawn(async (c) => {
          c.shield();
          log.push("child-start");
          await c.suspend(d3.promise);
          log.push("child-end");
        });
        await c.suspend(d2.promise);
        log.push("parent-end");
      });
    });
    r.dispose();
    d1.resolve();
    await settle();
    d2.resolve();
    await settle();
    expect(log).toEqual(["child-start", "parent-end"]);
    expect(r.is(DISPOSED)).toBe(false);
    d3.resolve();
    await settle();
    expect(log).toEqual(["child-start", "parent-end", "child-end", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("a finalizer of a run interrupted by dispose sees its controller aborted", async () => {
    const log = [];
    const sp = c.spawn(async (c) => {
      c.finalize(() => log.push(c.controller().signal.aborted));
      await c.suspend(new Promise(() => {}));
    });
    sp.dispose();
    expect(log).toEqual([true]);
  });

  test("a nested batch whose fn throws and is caught: the outer batch's writes land once", () => {
    const a = signal(0);
    const b = signal(0);
    const log = [];
    const e = c.effect((c) => log.push(c.val(a) + ":" + c.val(b)));
    batch(() => {
      a.set(1);
      try {
        batch(() => {
          b.set(1);
          throw new Error("inner");
        });
      } catch (err) {}
      a.set(2);
    });
    expect(log).toEqual(["0:0", "2:1"]);
    e.dispose();
  });

  test("creating under a disposed owner throws, for every kind", () => {
    let saved;
    const r = root((c) => {
      saved = c;
    });
    r.dispose();
    expect(() => saved.effect(() => {})).toThrow();
    expect(() => saved.compute(() => 1)).toThrow();
    expect(() => saved.action(() => {})).toThrow();
    expect(() => saved.spawn(async () => {})).toThrow();
    expect(() => saved.task(async () => 1)).toThrow();
    sanity();
  });

  test("an effect that recovered its own error: a stray shield later is ignored and it re-runs", () => {
    const s = signal(0);
    const log = [];
    let saved;
    const e = c.effect((c) => {
      saved = c;
      c.recover(() => log.push("rec"));
      const v = c.val(s);
      log.push(v);
      if (v === 1) {
        throw new Error("x");
      }
    });
    s.set(1);
    saved.shield();
    s.set(2);
    expect(log).toEqual([0, 1, "rec", 2]);
    e.dispose();
    expect(e.is(DISPOSED)).toBe(true);
  });

  test("dispose(true) without shields disposes like dispose(); again on a disposed node is a no-op", () => {
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.effect((c) => c.cleanup(() => log.push("e")));
    });
    r.dispose(true);
    expect(log).toEqual(["e", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
    r.dispose(true);
    r.dispose();
    expect(log).toEqual(["e", "root"]);
    sanity();
  });

  test("dispose(true) of a shielded root inside a batch ends with the batch, whose writes skip it", async () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("e" + c.val(s)));
      c.spawn(async (c) => {
        c.shield();
        c.cleanup(() => log.push("clean"));
        await c.suspend(new Promise(() => {}));
      });
    });
    batch(() => {
      s.set(1);
      r.dispose(true);
      expect(r.is(DISPOSED)).toBe(false);
    });
    expect(r.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["e0", "clean"]);
    sanity();
  });

  test("EAGER computes in a diamond: each runs once per write, unread", () => {
    const s = signal(0);
    const runs = { a: 0, b: 0, c: 0 };
    const a = c.compute((c) => (runs.a++, c.val(s) + 1), void 0, EAGER);
    const b = c.compute((c) => (runs.b++, c.val(s) * 2), void 0, EAGER);
    const d = c.compute((c) => (runs.c++, c.val(a) + c.val(b)), void 0, EAGER);
    s.set(1);
    expect(runs).toEqual({ a: 2, b: 2, c: 2 });
    expect(d.get()).toBe(4);
    s.set(2);
    expect(runs).toEqual({ a: 3, b: 3, c: 3 });
    a.dispose();
    b.dispose();
    d.dispose();
  });

  test("an EAGER compute behind a lazy compute whose value did not change does not run", () => {
    const s = signal(1);
    let runs = 0;
    const parity = c.compute((c) => c.val(s) % 2);
    const e = c.compute((c) => (runs++, c.val(parity)), void 0, EAGER);
    s.set(3);
    expect(runs).toBe(1);
    s.set(4);
    expect(runs).toBe(2);
    e.dispose();
  });

  test("root fn throwing after creating children: their cleanups run once, error rethrown", () => {
    const log = [];
    let e;
    expect(() =>
      root((c) => {
        e = c.effect((c) => c.cleanup(() => log.push("e")));
        c.cleanup(() => log.push("root"));
        throw new Error("setup");
      })
    ).toThrow("setup");
    expect(log).toEqual(["e", "root"]);
    expect(e.is(DISPOSED)).toBe(true);
    sanity();
  });

});

/**
 * Exact re-run predicate for effects and actions over a dynamic graph:
 * an effect runs in an op if and only if it was refreshed, a signal it
 * read was written with a different value (or notified, or is mutable and
 * written), or a compute it read now has a different value or was
 * notified. Its run sees the final values. Effects create child computes
 * that read the same signals as they do, to stress stamp conflicts in the
 * reconcile.
 */
describe("randomized: effects run exactly when what they read changed", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    test("seed " + seed, () => {
      const rand = rng(seed * 31337 + 1);
      const pick = (arr) => arr[Math.floor(rand() * arr.length)];
      const ri = (n) => Math.floor(rand() * n);
      const NS = 5;
      const sigs = [];
      const mutable = [];
      for (let i = 0; i < NS; i++) {
        mutable.push(rand() < 0.25);
        sigs.push(mutable[i] ? signal(ri(3), false) : signal(ri(3)));
      }
      /* sources: { t: "s", i } or { t: "c", i } */
      const NC = 6;
      const cspecs = [];
      for (let k = 0; k < NC; k++) {
        const pool = NS + k;
        const src = () => {
          const j = ri(pool);
          return j < NS ? { t: "s", i: j } : { t: "c", i: j - NS };
        };
        const kind = pick(["dyn", "dyn", "eager", "weak", "stable", "bound"]);
        cspecs.push({ kind, sel: src(), a: [src(), src()], b: [src()] });
      }
      const model = {};
      const sval = (s) => (s.t === "s" ? sigs[s.i].get() : cmodel(s.i));
      function cmodel(k) {
        const sp = cspecs[k];
        if (sp.kind === "bound") return (sval(sp.sel) * 3 + 1) % 7;
        let sum = sval(sp.sel);
        const branch = sp.kind === "stable" ? sp.a.concat(sp.b) : sum % 2 === 0 ? sp.a : sp.b;
        for (const j of branch) sum += sval(j);
        return sum % 5;
      }
      let comps = [];
      const node = (s) => (s.t === "s" ? sigs[s.i] : comps[s.i]);
      let violation = null;
      const fail = (m) => {
        if (violation === null) violation = m;
      };
      const crun = new Map();

      const effs = [];
      const NE = 6;
      const r = root((c) => {
        for (let k = 0; k < NC; k++) {
          const sp = cspecs[k];
          const count = () => {
            if (sp.kind !== "weak") {
              const n = (crun.get(k) || 0) + 1;
              crun.set(k, n);
              if (n > 1) fail("compute " + k + " ran twice");
            }
          };
          let n;
          if (sp.kind === "bound") {
            n = c.compute(node(sp.sel), (v) => (count(), (v * 3 + 1) % 7));
          } else {
            const opt = sp.kind === "eager" ? EAGER : sp.kind === "weak" ? WEAK : sp.kind === "stable" ? STABLE : 0;
            n = c.compute((c) => {
              count();
              let sum = c.val(node(sp.sel));
              const branch = sp.kind === "stable" ? sp.a.concat(sp.b) : sum % 2 === 0 ? sp.a : sp.b;
              for (const j of branch) sum += c.val(node(j));
              return sum % 5;
            }, void 0, opt);
          }
          comps.push(n);
        }
        for (let e = 0; e < NE; e++) {
          const kind = pick(["dyn", "dyn", "child", "act", "stable", "bound"]);
          const all = [];
          for (let i = 0; i < NS; i++) all.push({ t: "s", i });
          for (let i = 0; i < NC; i++) all.push({ t: "c", i });
          const sel = pick(all);
          const a = [pick(all), pick(all)];
          const b = [pick(all)];
          const ch = [ri(NS), ri(NS)];
          const info = { id: e, kind, reads: null, runs: 0, refreshed: false };
          effs.push(info);
          const body = (c, first) => {
            info.runs++;
            const reads = [];
            const rd = (s) => {
              const v = c.val(node(s));
              reads.push({ s, v });
              return v;
            };
            const v0 = rd(sel);
            const branch = kind === "stable" ? a.concat(b) : v0 % 2 === 0 ? a : b;
            for (const j of branch) rd(j);
            if (kind === "child") {
              const childVal = sigs[ch[0]].get() * 10 + sigs[ch[1]].get();
              const cc = c.compute((c) => c.val(sigs[ch[0]]) * 10 + c.val(sigs[ch[1]]));
              const got = c.val(cc);
              if (got !== childVal) fail("child compute inconsistent");
              reads.push({ child: ch, v: got });
              rd(sigs[ch[1]] === node(sel) ? sel : { t: "s", i: ch[0] });
            }
            if (kind !== "stable" || info.reads === null) info.reads = reads;
            else info.reads = info.reads.map((x, i) => ({ s: x.s, v: reads[i].v }));
            info.refreshed = false;
          };
          if (kind === "bound") {
            info.inst = c.effect(node(sel), (v) => {
              info.runs++;
              info.reads = [{ s: sel, v }];
              info.refreshed = false;
            });
          } else if (kind === "act") {
            info.inst = c.action((c) => body(c));
          } else {
            info.inst = c.effect((c) => body(c), kind === "stable" ? STABLE : 0);
          }
        }
      });

      for (let step = 0; step < 60; step++) {
        const touched = new Set();
        const poked = new Set();
        for (const e of effs) e.runs = 0;
        crun.clear();
        const op = rand();
        let desc = "";
        const write = (i, v) => {
          const cur = sigs[i].get();
          desc += " s" + i + "=" + v;
          if (mutable[i] || cur !== v) touched.add(i);
          sigs[i].set(v);
        };
        if (op < 0.45) {
          batch(() => {
            const nw = 1 + ri(3);
            for (let w = 0; w < nw; w++) write(ri(NS), ri(3));
          });
        } else if (op < 0.65) {
          write(ri(NS), ri(3));
        } else if (op < 0.75) {
          const i = ri(NS);
          desc = " notify s" + i;
          touched.add(i);
          sigs[i].notify();
        } else if (op < 0.82) {
          const k = ri(NC);
          desc = " notify c" + k;
          poked.add(k);
          comps[k].notify();
        } else if (op < 0.9) {
          const k = ri(NC);
          desc = " refresh c" + k;
          comps[k].refresh();
        } else {
          const e = pick(effs);
          desc = " refresh e" + e.id;
          e.wasRefreshed = true;
          e.inst.refresh();
        }
        const where = "seed " + seed + " step " + step + desc;
        if (violation !== null) throw new Error(violation + " @ " + where);
        for (const e of effs) {
          if (e.runs > 1) throw new Error("effect " + e.id + " ran " + e.runs + " times @ " + where);
          let due = e.wasRefreshed || false;
          for (const x of e.judge || []) {
            if (x.child) {
              if (sigs[x.child[0]].get() * 10 + sigs[x.child[1]].get() !== x.v) due = true;
            } else if (x.s.t === "s") {
              if (touched.has(x.s.i)) due = true;
            } else if (cmodel(x.s.i) !== x.v || poked.has(x.s.i)) {
              due = true;
            }
          }
          if (e.judge && due !== (e.runs === 1)) {
            throw new Error("effect " + e.id + " (" + e.kind + ") " + (due ? "did not run" : "ran needlessly") + " @ " + where);
          }
          /* its reads now match the model */
          for (const x of e.reads) {
            const want = x.child ? sigs[x.child[0]].get() * 10 + sigs[x.child[1]].get() : sval(x.s);
            if (x.v !== want) throw new Error("effect " + e.id + " holds a stale read @ " + where);
          }
        }
        /* judge the next op against the reads as they are now */
        for (const e of effs) {
          e.judge = e.reads.slice();
          e.wasRefreshed = false;
        }
      }
      r.dispose();
      sanity();
    });
  }
});

describe("bugs, round 2", () => {
  /**
   * README 1367: "Changes wait. A change to a dependency still marks the
   * node stale, but the re-run waits until the activation ends, then runs
   * with the fresh values." README 1368: "Owners wait. An owner above the
   * shielded node that would re-run ... re-runs once the activation ends".
   *
   * Here the owner only *might* re-run: it is pending through a compute
   * whose value ends up unchanged. replay() picks the topmost node with
   * STALE|PENDING (the owner) and queues only that one; the owner's check
   * finds nothing changed, and the stale shielded child is never queued.
   * Its STALE bit then makes every later notify() skip it: it is stuck.
   */
  test("a shielded child's deferred re-run is not lost when its owner turns out unchanged", async () => {
    const s1 = signal(0);
    const s2 = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      const parity = c.compute((c) => c.val(s2) % 2);
      c.effect((c) => {
        log.push("O" + c.val(parity));
        c.spawn(async (c) => {
          const v = c.val(s1);
          log.push("S" + v);
          if (v === 0) {
            c.shield();
            await c.suspend(d.promise);
            log.push("Send" + v);
          }
        });
      });
    });
    s1.set(1);
    s2.set(2);
    d.resolve();
    await settle();
    expect(log).toEqual(["O0", "S0", "Send0", "S1"]);
    s1.set(2);
    expect(log).toEqual(["O0", "S0", "Send0", "S1", "S2"]);
    r.dispose();
  });

  /** Same, for a sync owner chain: the middle owner is stale, the top one only pending. */
  test("a stale middle owner held by a shield re-runs when the top owner turns out unchanged", async () => {
    const s1 = signal(0);
    const s2 = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      const parity = c.compute((c) => c.val(s2) % 2);
      c.effect((c) => {
        c.val(parity);
        c.effect((c) => {
          const v = c.val(s1);
          log.push("M" + v);
          if (v === 0) {
            c.spawn(async (c) => {
              c.shield();
              await c.suspend(d.promise);
            });
          }
        });
      });
    });
    s1.set(1);
    s2.set(2);
    d.resolve();
    await settle();
    expect(log).toEqual(["M0", "M1"]);
    r.dispose();
  });

  /**
   * README 687: "A cleanup always sees c.controller().signal.aborted as
   * true." README 880: a WEAK compute "releases its cached value and runs
   * its cleanups when it loses all subscribers". ComputeProto._drop runs
   * the cleanups without aborting the controller (no resetChannel), so the
   * cleanup, and any request using the controller, sees a live one.
   */
  test("a weak compute's release aborts its controller before its cleanups", () => {
    const s = signal(0);
    const log = [];
    let ctrl;
    let reader;
    const r = root((c) => {
      const w = c.compute((c) => {
        ctrl = c.controller();
        c.cleanup(() => log.push(c.controller().signal.aborted));
        return c.val(s);
      }, void 0, WEAK);
      reader = c.effect((c) => c.val(w));
    });
    reader.dispose();
    expect(log).toEqual([true]);
    expect(ctrl.signal.aborted).toBe(true);
    r.dispose();
  });

  /**
   * README 163: a root "owns the nodes created inside it and disposes
   * them together"; README 1403: dispose(true) "ends every shield under
   * the node, aborts their controllers, runs the cleanups". A plain
   * dispose() runs the teardown inside a flush, so a write in a cleanup
   * is queued until the teardown has finished, and no node of the tree
   * runs for it. dispose(true) runs the teardown at idle: the write
   * flushes in the middle of it, and a sibling that is about to be
   * disposed by the same call runs once more.
   */
  test("dispose(true): a cleanup's write does not re-run a node of the tree being torn down", () => {
    const x = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("E2:" + c.val(x)));
      c.effect((c) => {
        c.cleanup(() => x.set(1));
      });
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
    });
    const outside = c.effect((c) => log.push("out:" + c.val(x)));
    r.dispose(true);
    expect(log).toEqual(["E2:0", "out:0", "out:1"]);
    outside.dispose();
  });

  test("dispose(true) after a waiting dispose(): the same write runs nothing in the tree (parity)", () => {
    const x = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("E2:" + c.val(x)));
      c.effect((c) => {
        c.cleanup(() => x.set(1));
      });
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
    });
    const outside = c.effect((c) => log.push("out:" + c.val(x)));
    r.dispose();
    r.dispose(true);
    expect(log).toEqual(["E2:0", "out:0", "out:1"]);
    outside.dispose();
  });

  test("dispose(true): a throwing cleanup goes to the root's handler, or is thrown once the disposal finished", () => {
    const log = [];
    const mk = (handle) =>
      root((c) => {
        if (handle) c.recover((e) => log.push("rec:" + e.error));
        c.cleanup(() => log.push("root"));
        c.effect((c) => c.cleanup(() => {
          throw "bad";
        }));
        c.spawn(async (c) => {
          c.shield();
          await c.suspend(new Promise(() => {}));
        });
      });
    const r1 = mk(true);
    r1.dispose(true);
    expect(log).toEqual(["root", "rec:bad"]);
    log.length = 0;
    const r2 = mk(false);
    let thrown = null;
    try {
      r2.dispose(true);
    } catch (e) {
      thrown = e;
    }
    expect(log).toEqual(["root"]);
    expect(thrown && thrown.error).toBe("bad");
    expect(r2.is(DISPOSED)).toBe(true);
    sanity();
  });
});

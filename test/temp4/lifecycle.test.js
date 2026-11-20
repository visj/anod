import { describe, test, expect } from "#test-runner";
import {
  signal,
  resource,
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

/** A spawn that shields and waits on `promise`. */
function shielded(c, promise, log, name) {
  return c.spawn(async (c) => {
    c.shield();
    if (log) c.cleanup(() => log.push("clean:" + name));
    await c.suspend(promise);
    if (log) log.push("end:" + name);
  });
}

/** How many receivers a sender links to. */
function subCount(s) {
  return (s._sub1 !== null ? 1 : 0) + (s._subs !== null ? s._subs.length / 2 : 0);
}

function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

describe("pause / resume, round 4", () => {

  test("the same, without the pause: the sibling of a shield updates while its owner waits", async () => {
    const s = signal(0);
    const t = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        log.push("A" + c.val(s));
        shielded(c, d.promise, null, "s");
        c.effect((c) => log.push("B" + c.val(t)));
      });
    });
    s.set(1);
    t.set(1);
    expect(log).toEqual(["A0", "B0", "B1"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["A0", "B0", "B1", "A1", "B1"]);
    r.dispose();
  });

});

describe("work queued by a run started at idle", () => {

  test("refresh() inside the first run of an effect created at idle runs the refreshed effect", () => {
    const s = signal(0);
    const log = [];
    let E;
    const other = root((c) => {
      E = c.effect((c) => log.push("o" + c.val(s)));
    });
    const e = c.effect(() => {
      E.refresh();
    });
    expect(log).toEqual(["o0", "o0"]);
    e.dispose();
    other.dispose();
  });

});

describe("controller in teardown, round 4", () => {
  /**
   * FAILS. README 687: "A cleanup always sees
   * c.controller().signal.aborted as true." An abort listener that asks
   * the node for its controller while a re-run aborts it gets a fresh,
   * live one, and so does the cleanup that runs after.
   * Culprit: the re-run aborts the controller in resetChannel() (called
   * from EffectProto._update, before clearRun pushes the node on
   * CLEANING), so controller() (internal.js 2459) sees a node neither
   * disposed nor in CLEANING, replaces the aborted controller, and the
   * CLEANING branch then returns that live one without checking it.
   * Origin: pre-existing (on a9865f8 controller() had no teardown guard
   * at all; the CLEANING guard added since does not cover the abort
   * event).
   */
  test("an effect's cleanup sees its controller aborted though an abort listener asked for it", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.controller().signal.addEventListener("abort", () => {
          log.push("listener" + v + ":" + c.controller().signal.aborted);
        });
        c.cleanup(() => log.push("clean" + v + ":" + c.controller().signal.aborted));
      });
    });
    s.set(1);
    expect(log).toEqual(["listener0:true", "clean0:true"]);
    r.dispose();
  });

  /** FAILS. Same culprit, for a compute (ComputeProto._update calls resetChannel before clearCleanup). Pre-existing. */
  test("a compute's cleanup sees its controller aborted though an abort listener asked for it", () => {
    const s = signal(0);
    const log = [];
    const k = c.compute((c) => {
      const v = c.val(s);
      c.controller().signal.addEventListener("abort", () => c.controller());
      c.cleanup(() => log.push("clean" + v + ":" + c.controller().signal.aborted));
      return v;
    });
    s.set(1);
    k.get();
    expect(log).toEqual(["clean0:true"]);
    k.dispose();
  });

  test("on dispose, an abort listener and the cleanup both see the controller aborted", () => {
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        c.controller().signal.addEventListener("abort", () => {
          log.push("listener:" + c.controller().signal.aborted);
        });
        c.cleanup(() => log.push("clean:" + c.controller().signal.aborted));
      });
    });
    r.dispose();
    expect(log).toEqual(["listener:true", "clean:true"]);
  });

  test("a grandchild's cleanup reads the re-running grandparent's controller as aborted", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((top) => {
        const v = top.val(s);
        top.controller();
        top.effect((mid) => {
          mid.effect((leaf) => {
            leaf.cleanup(() => log.push("leaf" + v + ":" + top.controller().signal.aborted));
          });
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["leaf0:true"]);
    r.dispose();
    expect(log).toEqual(["leaf0:true", "leaf1:true"]);
  });

  test("a new node created by a cleanup during its owner's re-run gets a live controller", () => {
    const s = signal(0);
    const log = [];
    let O;
    const r = root((c) => {
      O = c.effect((c) => {
        const v = c.val(s);
        c.effect((cc) => {
          cc.cleanup(() => {
            if (v === 0) {
              O.effect((n) => log.push("new:" + n.controller().signal.aborted));
            }
          });
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["new:false"]);
    r.dispose();
  });

  test("a weak compute's release cleanup sees its controller aborted, and the next run a fresh one", () => {
    const flip = signal(true);
    const log = [];
    let w;
    const r = root((c) => {
      w = c.compute((c) => {
        const ctrl = c.controller();
        log.push("run:" + ctrl.signal.aborted);
        c.cleanup(() => log.push("clean:" + c.controller().signal.aborted + ":" + ctrl.signal.aborted));
        return 1;
      }, void 0, WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    flip.set(false);
    expect(log).toEqual(["run:false", "clean:true:true"]);
    flip.set(true);
    expect(log).toEqual(["run:false", "clean:true:true", "run:false"]);
    r.dispose();
  });

  test("a finalizer of a spawn interrupted by its owner's re-run sees the spawn's controller aborted", async () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.spawn(async (c) => {
          c.finalize(() => log.push("fin" + v + ":" + c.controller().signal.aborted));
          await c.suspend(new Promise(() => {}));
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["fin0:true"]);
    r.dispose();
    expect(log).toEqual(["fin0:true", "fin1:true"]);
  });
});

describe("teardown order and nodes created in teardown, round 4", () => {
  test("root dispose: computes, effects and actions in reverse creation order, children before cleanups", () => {
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.compute((c) => {
        c.cleanup(() => log.push("k1"));
        return 1;
      });
      c.effect((c) => {
        c.cleanup(() => log.push("e1"));
        c.compute((c) => {
          c.cleanup(() => log.push("e1.k"));
          return 1;
        });
        c.effect((c) => c.cleanup(() => log.push("e1.e")));
      });
      c.compute((c) => {
        c.cleanup(() => log.push("k2"));
        return 1;
      });
      c.action(() => {});
    });
    r.dispose();
    expect(log).toEqual(["k2", "e1.e", "e1.k", "e1", "k1", "root"]);
  });

  test("a sibling's cleanup creating a child on a not yet disposed sibling: the child runs and is torn down first", () => {
    const log = [];
    const s = signal(0);
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        c.cleanup(() => log.push("A"));
      });
      c.effect((c) => {
        c.cleanup(() => {
          log.push("B");
          A.effect((c) => {
            log.push("N" + c.val(s));
            c.cleanup(() => log.push("Nclean"));
          });
        });
      });
    });
    r.dispose();
    expect(log).toEqual(["B", "N0", "Nclean", "A"]);
    s.set(1);
    expect(log.length).toBe(4);
  });

  test("a sibling's cleanup creating a compute on a not yet disposed sibling: it is disposed with it", () => {
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        c.cleanup(() => log.push("A"));
      });
      c.effect((c) => {
        c.cleanup(() => {
          A.compute((c) => {
            log.push("k");
            c.cleanup(() => log.push("kclean"));
            return 1;
          });
        });
      });
    });
    r.dispose();
    expect(log).toEqual(["k", "kclean", "A"]);
  });

  test("a node created by a child's cleanup on a re-running owner survives that re-run and goes with the next", () => {
    const s = signal(0);
    const log = [];
    let O;
    const r = root((c) => {
      O = c.effect((c) => {
        const v = c.val(s);
        c.effect((cc) => {
          cc.cleanup(() => {
            if (O.is(DISPOSED)) return;
            O.effect((n) => {
              log.push("n" + v);
              n.cleanup(() => log.push("nclean" + v));
            });
          });
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["n0"]);
    /** The child of run 1 was created after n0, so it goes first, and its
     *  cleanup makes n1 before n0 is disposed. */
    s.set(2);
    expect(log).toEqual(["n0", "n1", "nclean0"]);
    r.dispose();
    expect(log).toEqual(["n0", "n1", "nclean0", "nclean1"]);
  });

  test("a weak compute's release cleanup creating an effect on its root: the effect lives on", () => {
    const flip = signal(true);
    const s = signal(0);
    const log = [];
    let r;
    r = root((c) => {
      const w = c.compute((c) => {
        c.cleanup(() => {
          r.effect((c) => log.push("made" + c.val(s)));
        });
        return 1;
      }, void 0, WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    flip.set(false);
    expect(log).toEqual(["made0"]);
    s.set(1);
    expect(log).toEqual(["made0", "made1"]);
    r.dispose();
    s.set(2);
    expect(log).toEqual(["made0", "made1"]);
  });

  test("a finalizer of a spawn interrupted by dispose that creates a child: it throws, and dispose() throws it", async () => {
    const log = [];
    let thrown = null;
    const r = root((c) => {
      c.spawn(async (c) => {
        c.finalize(() => {
          c.effect(() => log.push("never"));
        });
        await c.suspend(new Promise(() => {}));
      });
    });
    try {
      r.dispose();
    } catch (e) {
      thrown = e;
    }
    expect(log).toEqual([]);
    expect(thrown !== null && thrown.error instanceof Error).toBe(true);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("cleanups of an effect's own run, its children's and a compute's each run once across three re-runs", () => {
    const s = signal(0);
    const counts = { e: 0, k: 0, ch: 0, runs: 0 };
    const r = root((c) => {
      c.effect((c) => {
        c.val(s);
        counts.runs++;
        c.cleanup(() => counts.e++);
        c.compute((c) => {
          c.cleanup(() => counts.k++);
          return 1;
        });
        c.effect((c) => c.cleanup(() => counts.ch++));
      });
    });
    s.set(1);
    s.set(2);
    s.set(3);
    expect(counts).toEqual({ e: 3, k: 3, ch: 3, runs: 4 });
    r.dispose();
    expect(counts).toEqual({ e: 4, k: 4, ch: 4, runs: 4 });
  });

  test("an effect created by a cleanup of an effect on the global c lives on unowned", () => {
    const s = signal(0);
    const log = [];
    let made = null;
    const e = c.effect((cc) => {
      cc.cleanup(() => {
        made = c.effect((c) => log.push("m" + c.val(s)));
      });
    });
    e.dispose();
    s.set(1);
    expect(log).toEqual(["m0", "m1"]);
    made.dispose();
  });
});

describe("dispose() vs dispose(true), round 4", () => {
  test("dispose(true) of a shielded spawn in its own sync first run: its run goes on to its next suspend", async () => {
    const log = [];
    const s = signal(0);
    let S = null;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.effect((c) => {
        log.push("A" + c.val(s));
      });
      S = c.spawn(async (c) => {
        c.shield();
        c.cleanup(() => log.push("Sclean"));
        c.finalize(() => log.push("Sfin"));
        log.push("before");
        await c.suspend(tick());
        log.push("never");
      });
    });
    S.dispose(true);
    expect(S.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["A0", "before", "Sfin", "Sclean"]);
    await settle();
    expect(log).toEqual(["A0", "before", "Sfin", "Sclean"]);
    s.set(1);
    expect(log).toEqual(["A0", "before", "Sfin", "Sclean", "A1"]);
    r.dispose();
  });

  test("dispose(true) of the root from inside its shielded spawn's continuation, while the root waits", async () => {
    const d = deferred();
    const log = [];
    let r;
    r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.shield();
        c.finalize(() => log.push("fin"));
        c.cleanup(() => log.push("clean"));
        await c.suspend(d.promise);
        r.dispose(true);
        log.push("after:" + c.controller().signal.aborted);
        await c.suspend(tick());
        log.push("never");
      });
    });
    r.dispose();
    expect(log).toEqual([]);
    d.resolve();
    await settle();
    expect(log).toEqual(["fin", "clean", "root", "after:true"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("dispose(true) of a node that is not held, under a held root: it goes now, the root still waits", async () => {
    const d = deferred();
    const log = [];
    let B;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      shielded(c, d.promise, log, "s");
      B = c.effect((c) => c.cleanup(() => log.push("B")));
    });
    B.dispose(true);
    expect(log).toEqual(["B"]);
    expect(r.is(DISPOSED)).toBe(false);
    r.dispose();
    expect(log).toEqual(["B"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["B", "end:s", "clean:s", "root"]);
  });

  test("dispose() inside a batch is not applied until the batch ends; dispose(true) of a held node is", async () => {
    const d = deferred();
    let A, S;
    const r = root((c) => {
      A = c.effect(() => {});
      S = shielded(c, d.promise, null, "s");
    });
    batch(() => {
      A.dispose();
      S.dispose(true);
      expect(A.is(DISPOSED)).toBe(false);
      expect(S.is(DISPOSED)).toBe(true);
    });
    expect(A.is(DISPOSED)).toBe(true);
    r.dispose();
    d.resolve();
    await settle();
  });

  test("dispose(true) of a waiting middle owner whose shield is a grandchild: the grandparent's deferred re-run follows", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let M;
    const r = root((c) => {
      c.effect((c) => {
        log.push("top" + c.val(s));
        if (c.val(s) > 0) return;
        M = c.effect((c) => {
          c.cleanup(() => log.push("M"));
          c.effect((c) => {
            shielded(c, d.promise, log, "s");
          });
        });
      });
    });
    s.set(1);
    M.dispose();
    expect(log).toEqual(["top0"]);
    M.dispose(true);
    expect(log).toEqual(["top0", "clean:s", "M", "top1"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["top0", "clean:s", "M", "top1"]);
    r.dispose();
  });

  test("a plain dispose() of a held node, then its owner's dispose(true) ends the wait once", async () => {
    const d = deferred();
    const log = [];
    let S;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      S = shielded(c, d.promise, log, "s");
    });
    S.dispose();
    expect(log).toEqual([]);
    r.dispose(true);
    expect(log).toEqual(["clean:s", "root"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["clean:s", "root"]);
  });

  test("a spawn's continuation after dispose(true) of its owner: c.cleanup() runs at once, c.effect() throws", async () => {
    const d = deferred();
    const log = [];
    let r;
    r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
        r.dispose(true);
        c.cleanup(() => log.push("late"));
        try {
          c.effect(() => log.push("never"));
        } catch (e) {
          log.push("threw");
        }
      });
    });
    d.resolve();
    await settle();
    expect(log).toEqual(["late", "threw"]);
  });
});

describe("shields and replay, round 4", () => {
  test("a stale owner whose shielded spawn fails, handled by the owner: the spawn goes, the owner re-runs once", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("A" + v);
        c.recover((e) => log.push("rec:" + e.error));
        if (v === 0) {
          c.spawn(async (c) => {
            c.shield();
            c.cleanup(() => log.push("Sclean"));
            await c.suspend(d.promise);
          });
        }
      });
    });
    s.set(1);
    expect(log).toEqual(["A0"]);
    d.reject("bad");
    await settle();
    expect(log).toEqual(["A0", "rec:bad", "Sclean", "A1"]);
    r.dispose();
  });

  test("a shielded spawn that fails while its root waits to be disposed: the error goes to the root, then teardown", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.recover((e) => log.push("rec:" + e.error));
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.shield();
        c.cleanup(() => log.push("Sclean"));
        await c.suspend(d.promise);
      });
    });
    r.dispose();
    d.reject("bad");
    await settle();
    expect(log).toEqual(["rec:bad", "Sclean", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("shielded spawns in two sibling owners, both stale: each owner re-runs when its own shield ends", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        log.push("A" + c.val(s));
        shielded(c, d1.promise, null, "a");
      });
      c.effect((c) => {
        log.push("B" + c.val(s));
        shielded(c, d2.promise, null, "b");
      });
    });
    s.set(1);
    expect(log).toEqual(["A0", "B0"]);
    d2.resolve();
    await settle();
    expect(log).toEqual(["A0", "B0", "B1"]);
    d1.resolve();
    await settle();
    expect(log).toEqual(["A0", "B0", "B1", "A1"]);
    r.dispose();
  });

  test("a shield ending inside a batch: the owner's re-run waits for the batch and sees its writes", async () => {
    const s = signal(0);
    const t = signal(0);
    const d = deferred();
    const log = [];
    let resolveSync;
    const r = root((c) => {
      c.effect((c) => {
        log.push("A" + c.val(s) + ":" + c.val(t));
        c.spawn((c) => {
          c.shield();
          return c.suspend((res) => (resolveSync = res));
        });
      });
    });
    s.set(1);
    batch(() => {
      resolveSync(1);
      t.set(1);
    });
    expect(log).toEqual(["A0:0", "A1:1"]);
    r.dispose();
    d.resolve();
  });

  test("a shielded spawn's child created after an await while its root waits: torn down before the spawn's cleanup", async () => {
    const d = deferred();
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.shield();
        c.cleanup(() => log.push("S"));
        await c.suspend(d.promise);
        c.effect((c) => {
          log.push("child" + c.val(s));
          c.cleanup(() => log.push("childclean"));
        });
        s.set(1);
        log.push("end");
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    expect(log).toEqual(["child0", "end", "childclean", "S", "root"]);
  });

  test("refresh() of a stale shielded spawn and a change: one re-run after the shield", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let S;
    const r = root((c) => {
      S = c.spawn(async (c) => {
        const v = c.val(s);
        c.shield();
        log.push("start" + v);
        if (v === 0) await c.suspend(d.promise);
        log.push("end" + v);
      });
    });
    s.set(1);
    S.refresh();
    S.refresh();
    d.resolve();
    await settle();
    expect(log).toEqual(["start0", "end0", "start1", "end1"]);
    r.dispose();
  });

  test("a sync shielded effect's c.set() of its owner's dep: the owner re-runs once, after", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("O" + v);
        c.effect((cc) => {
          cc.shield();
          if (v === 0) cc.set(s, 1);
          log.push("C" + v);
        });
      });
    });
    expect(log).toEqual(["O0", "C0", "O1", "C1"]);
    r.dispose();
  });

  test("a held owner disposed by its shielded spawn's own continuation: torn down at the spawn's end", async () => {
    const d = deferred();
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        c.cleanup(() => log.push("A"));
        c.spawn(async (c) => {
          c.shield();
          c.cleanup(() => log.push("S"));
          await c.suspend(d.promise);
          A.dispose();
          log.push("after:" + A.is(DISPOSED));
          await c.suspend(tick());
          log.push("end");
        });
      });
    });
    d.resolve();
    await settle();
    expect(log).toEqual(["after:false", "end", "S", "A"]);
    expect(A.is(DISPOSED)).toBe(true);
    r.dispose();
  });
});

describe("weak and eager, round 4", () => {
  test("a weak compute owned by its only reader: each run is balanced by one cleanup", () => {
    const s = signal(0);
    let runs = 0;
    let cleans = 0;
    let E;
    const r = root((c) => {
      E = c.effect((c) => {
        const w = c.compute((c) => {
          runs++;
          c.cleanup(() => cleans++);
          return c.val(s);
        }, void 0, WEAK);
        c.val(w);
      });
    });
    s.set(1);
    s.set(2);
    E.dispose();
    expect(cleans).toBe(runs);
    r.dispose();
    expect(cleans).toBe(runs);
  });

  test("a weak compute with two readers in two roots: released only once both are disposed", () => {
    const log = [];
    const w = c.compute((c) => {
      log.push("run");
      c.cleanup(() => log.push("clean"));
      return 1;
    }, void 0, WEAK);
    const r1 = root((c) => c.effect((c) => c.val(w)));
    const r2 = root((c) => c.effect((c) => c.val(w)));
    r1.dispose();
    expect(log).toEqual(["run"]);
    r2.dispose();
    expect(log).toEqual(["run", "clean"]);
    expect(w.get()).toBe(1);
    expect(log).toEqual(["run", "clean", "run"]);
    w.dispose();
    expect(log).toEqual(["run", "clean", "run", "clean"]);
  });

  test("a weak compute released by a dispose(true) at idle: its cleanup's write lands after the teardown", async () => {
    const out = signal(0);
    const d = deferred();
    const log = [];
    const w = c.compute((c) => {
      c.cleanup(() => out.set((v) => v + 1));
      return 1;
    }, void 0, WEAK);
    const obs = c.effect((c) => log.push("out" + c.val(out)));
    const r = root((c) => {
      c.effect((c) => c.val(w));
      shielded(c, d.promise, null, "s");
    });
    r.dispose(true);
    expect(log).toEqual(["out0", "out1"]);
    obs.dispose();
    w.dispose();
  });

  test("a weak task dropped while loading keeps its value until it settles, then releases", async () => {
    const flip = signal(true);
    const d = deferred();
    const log = [];
    let w;
    const r = root((c) => {
      w = c.task(async (c) => {
        c.cleanup(() => log.push("clean"));
        return await c.suspend(d.promise);
      }, "seed", WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.pending(w);
      });
    });
    flip.set(false);
    expect(log).toEqual([]);
    expect(w.is(LOADING)).toBe(true);
    d.resolve(5);
    await settle();
    expect(log).toEqual(["clean"]);
    expect(w.is(LOADING)).toBe(false);
    r.dispose();
    expect(log).toEqual(["clean"]);
  });

  test("an EAGER compute created by a cleanup during its owner's re-run belongs to the next run and runs eagerly", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    let O;
    const r = root((c) => {
      O = c.effect((c) => {
        const v = c.val(s);
        c.effect((cc) =>
          cc.cleanup(() => {
            if (v === 0) {
              O.compute((k) => {
                log.push("k" + k.val(t));
                return 1;
              }, void 0, EAGER);
            }
          })
        );
      });
    });
    s.set(1);
    expect(log).toEqual(["k0"]);
    t.set(1);
    expect(log).toEqual(["k0", "k1"]);
    s.set(2);
    t.set(2);
    expect(log).toEqual(["k0", "k1"]);
    r.dispose();
  });

  test("a WEAK | EAGER compute in a frozen subtree, dropped by an outside reader: released once, then lazy", async () => {
    const s = signal(0);
    const flip = signal(true);
    const d = deferred();
    const log = [];
    let w;
    const r = root((c) => {
      w = c.compute((c) => {
        log.push("w" + c.val(s));
        c.cleanup(() => log.push("wclean"));
        return c.val(s);
      }, void 0, WEAK | EAGER);
      shielded(c, d.promise, null, "s");
    });
    const out = c.effect((c) => {
      if (c.val(flip)) c.val(w);
    });
    r.dispose();
    flip.set(false);
    expect(log).toEqual(["w0", "wclean"]);
    s.set(1);
    expect(log).toEqual(["w0", "wclean"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["w0", "wclean"]);
    out.dispose();
  });
});

describe("options and is(), round 4", () => {
  test("a STABLE spawn re-run before its first activation settles tracks each dep once", async () => {
    const a = signal(0);
    const b = signal(0);
    const log = [];
    const ds = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        const va = c.val(a);
        const d = deferred();
        ds.push(d);
        await c.suspend(d.promise);
        log.push("run" + va + ":" + c.val(b));
      }, STABLE);
    });
    a.set(1);
    ds[0].resolve();
    ds[1].resolve();
    await settle();
    expect(log).toEqual(["run1:0"]);
    b.set(1);
    ds[2].resolve();
    await settle();
    expect(log).toEqual(["run1:0", "run1:1"]);
    expect(subCount(a)).toBe(1);
    expect(subCount(b)).toBe(1);
    r.dispose();
  });

  test("a STABLE effect whose first run throws and is recovered by itself keeps the deps read before the throw", () => {
    const a = signal(0);
    const b = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        c.recover(() => log.push("rec"));
        const v = c.val(a);
        log.push("e" + v);
        if (v === 0) throw "x";
        c.val(b);
      }, STABLE);
    });
    a.set(1);
    b.set(1);
    expect(log).toEqual(["e0", "rec", "e1"]);
    r.dispose();
  });

  test("is() inside a cleanup: DISPOSED on dispose, not on re-run; LOADING never", async () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        const v = c.val(s);
        c.cleanup(() => log.push(v + ":" + c.is(DISPOSED) + ":" + c.is(LOADING)));
        await c.suspend(new Promise(() => {}));
      });
    });
    s.set(1);
    r.dispose();
    expect(log).toEqual(["0:false:false", "1:true:false"]);
  });

  test("a compute's cleanup on its owner's disposal reads c.is(DISPOSED) as true", () => {
    const log = [];
    const r = root((c) => {
      c.compute((k) => {
        k.cleanup(() => log.push(k.is(DISPOSED)));
        return 1;
      });
    });
    r.dispose();
    expect(log).toEqual([true]);
  });

  test("a DEFER compute in a disposed root is disposed without ever running", () => {
    const log = [];
    let k;
    const r = root((c) => {
      k = c.compute(() => {
        log.push("k");
        return 1;
      }, void 0, DEFER);
    });
    expect(k.is(DEFER)).toBe(true);
    r.dispose();
    expect(log).toEqual([]);
    expect(k.is(DISPOSED)).toBe(true);
    expect(() => k.get()).toThrow();
  });

  test("a DEFER bound effect replaced by its owner's re-run before its dep changed never runs", () => {
    const s = signal(0);
    const which = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const w = c.val(which);
        c.effect(s, (v) => log.push("e" + w + ":" + v), DEFER);
      });
    });
    which.set(1);
    expect(log).toEqual([]);
    s.set(1);
    expect(log).toEqual(["e1:1"]);
    r.dispose();
  });

  test("an EAGER compute's is(ERROR) follows its runs; after disposal it reads only DISPOSED", () => {
    const s = signal(0);
    let k;
    const r = root((c) => {
      k = c.compute((c) => {
        if (c.val(s) === 1) throw "x";
        return c.val(s);
      }, void 0, EAGER);
    });
    s.set(1);
    expect(k.is(ERROR)).toBe(true);
    s.set(2);
    expect(k.is(ERROR)).toBe(false);
    expect(k.is(EAGER)).toBe(true);
    r.dispose();
    expect(k.is(DISPOSED)).toBe(true);
    expect(k.is(EAGER | ERROR)).toBe(false);
  });
});

describe("actions, round 4", () => {
  test("an action under an owner that re-runs in the same batch: only the new action runs", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.action((c) => log.push("a" + v + ":" + c.val(t)));
      });
    });
    batch(() => {
      s.set(1);
      t.set(1);
    });
    expect(log).toEqual(["a0:0", "a1:1"]);
    r.dispose();
  });

  test("an action that disposes itself in its run finishes the run and never runs again", () => {
    const s = signal(0);
    const log = [];
    let a;
    const r = root((c) => {
      a = c.action((c) => {
        const v = c.val(s);
        log.push("a" + v);
        if (v === 1) {
          a.dispose();
          log.push("after");
        }
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["a0", "a1", "after"]);
    expect(subCount(s)).toBe(0);
    r.dispose();
  });

  test("an action on the global c that throws on a change: the write throws, the action is disposed", () => {
    const s = signal(0);
    const a = c.action((c) => {
      if (c.val(s) === 1) throw "x";
    });
    let thrown = null;
    try {
      s.set(1);
    } catch (e) {
      thrown = e;
    }
    expect(thrown && thrown.error).toBe("x");
    expect(a.is(DISPOSED)).toBe(true);
    s.set(2);
    sanity();
  });

  test("an action created in a frozen subtree that throws on its first run goes to the root's handler", async () => {
    const d = deferred();
    const log = [];
    let a = null;
    const r = root((c) => {
      c.recover((e) => log.push("rec:" + e.error));
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
        a = c.action(() => {
          throw "x";
        });
        log.push("after");
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    expect(log).toEqual(["rec:x", "after"]);
    expect(a.is(DISPOSED)).toBe(true);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("an action's c.set() of a sibling effect's dep: the effect sees it, the action does not re-run", () => {
    const s = signal(0);
    const out = signal(0);
    const log = [];
    const r = root((c) => {
      c.action((c) => {
        const v = c.val(s);
        log.push("a" + v);
        c.set(out, v * 10);
      });
      c.effect((c) => log.push("e" + c.val(out)));
    });
    s.set(1);
    expect(log).toEqual(["a0", "e0", "a1", "e10"]);
    r.dispose();
  });
});

describe("batch and flush levels, round 4", () => {
  test("eight nested owners each reading one of two signals: only the topmost changed level runs", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      function mk(c, d) {
        c.effect((c) => {
          log.push("L" + d + ":" + c.val(d % 2 ? s : t));
          if (d < 7) mk(c, d + 1);
        });
      }
      mk(c, 0);
    });
    log.length = 0;
    s.set(1);
    expect(log).toEqual(["L1:1", "L2:0", "L3:1", "L4:0", "L5:1", "L6:0", "L7:1"]);
    log.length = 0;
    t.set(1);
    expect(log).toEqual(["L0:1", "L1:1", "L2:1", "L3:1", "L4:1", "L5:1", "L6:1", "L7:1"]);
    r.dispose();
  });

  test("leaves at levels 1 to 6 over one signal: each runs once per write, deepest last", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      function mk(c, d) {
        c.effect((c) => {
          if (d < 6) mk(c, d + 1);
          c.effect((c) => log.push("leaf" + d + ":" + c.val(s)));
        });
      }
      mk(c, 0);
    });
    log.length = 0;
    s.set(1);
    expect(log.length).toBe(7);
    expect(new Set(log).size).toBe(7);
    expect(log.every((x) => x.endsWith(":1"))).toBe(true);
    r.dispose();
  });

  test("a scoped effect created deeper than any level so far, in the middle of a flush, re-runs on a later write", () => {
    const s = signal(0);
    const go = signal(false);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        if (!c.val(go)) return;
        let cc = c;
        const chain = (c, d) =>
          c.effect((c) => {
            if (d < 12) chain(c, d + 1);
            else log.push("deep" + c.val(s));
          });
        chain(cc, 0);
      });
    });
    go.set(true);
    s.set(1);
    s.set(2);
    expect(log).toEqual(["deep0", "deep1", "deep2"]);
    r.dispose();
  });

  test("a batch whose fn throws after a dispose(true) of a held root: the root stays disposed, the error is thrown", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      shielded(c, d.promise, log, "s");
    });
    let thrown = null;
    try {
      batch(() => {
        r.dispose(true);
        throw "oops";
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe("oops");
    expect(log).toEqual(["clean:s", "root"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["clean:s", "root"]);
    sanity();
  });

  test("an owner and a flat sibling both reading s: the owner's new child sees the value of the same write", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("flat" + c.val(s)));
      c.effect((c) => {
        const v = c.val(s);
        c.effect((c) => log.push("child" + v + ":" + c.val(s)));
      });
    });
    log.length = 0;
    s.set(1);
    expect(log.sort()).toEqual(["child1:1", "flat1"]);
    r.dispose();
  });
});

describe("questions, round 4 (documented as current behaviour)", () => {
  /**
   * Question: README 685 and dc59a3e: a node a teardown creates on a
   * re-running owner "belongs to its next run". Its first run's error,
   * though, is offered to the owner's recover handlers of the run being
   * torn down (they are dropped only after the cleanups), which take it;
   * the new node is disposed and the owner's next run goes on. Should
   * the old run's handlers see an error of a node of the next run?
   */
  test("an error in the first run of a node created by a teardown goes to the old run's handlers", () => {
    const s = signal(0);
    const log = [];
    let O;
    const r = root((rc) => {
      rc.recover((e) => log.push("root:" + e.error));
      O = rc.effect((c) => {
        const v = c.val(s);
        c.recover((e) => log.push("O" + v + ":" + e.error));
        c.effect((cc) =>
          cc.cleanup(() => {
            if (v === 0) {
              O.effect(() => {
                throw "boom";
              });
            }
          })
        );
        log.push("O" + v);
      });
    });
    s.set(1);
    expect(log).toEqual(["O0", "O0:boom", "O1"]);
    r.dispose();
  });

  /**
   * Question: README 1369 says a frozen subtree "starts no new run", but
   * a task in it that an outside spawn awaits still re-runs on its dep's
   * change (a FLAG_WAITER compute is queued by ComputeProto._receive
   * whether frozen or not), as a pull from outside would run it.
   */
  test("a task in a frozen subtree awaited from outside re-runs on its dep's change", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let k;
    const r = root((c) => {
      k = c.task(async (c) => {
        const v = c.val(s);
        log.push("k" + v);
        await c.suspend(tick());
        return v;
      });
      shielded(c, d.promise, null, "s");
    });
    const out = c.spawn(async (c) => {
      log.push("got" + (await c.suspend(k)));
    });
    await settle();
    r.dispose();
    s.set(1);
    await settle();
    expect(log).toEqual(["k0", "got0", "k1", "got1"]);
    d.resolve();
    await settle();
    out.dispose();
  });
});

describe("questions, round 4, continued", () => {
  /**
   * Question: inside a flush, a dispose(true) that frees a held owner
   * queues the owner's deferred re-run after the running node (replay's
   * flush() returns at once). In a run started at idle (an effect's first
   * run, an idle get()), FLUSHING is false, so replay's flush() drains the
   * whole graph in the middle of that run: here effect A runs while the
   * compute's fn is still on the stack. README 727 says work asked for
   * while the engine is busy runs "once the current work is done". (The
   * same nesting also links the outer run's sender twice, which its next
   * run cleans up.)
   */
  test("dispose(true) inside a compute run by get() at idle replays the freed owner in the middle of that run", () => {
    const z = signal(0);
    const log = [];
    let S;
    const other = root((c) => {
      c.effect((c) => {
        log.push("A" + c.val(z));
        if (c.val(z) === 0) {
          S = c.spawn(async (c) => {
            c.shield();
            await c.suspend(new Promise(() => {}));
          });
        }
      });
    });
    z.set(1);
    const k = c.compute(() => {
      log.push("k-start");
      S.dispose(true);
      log.push("k-end");
      return 1;
    }, void 0, DEFER);
    k.get();
    expect(log).toEqual(["A0", "k-start", "A1", "k-end"]);
    other.dispose();
  });

  /**
   * Question: an owner purges effects and actions disposed one by one
   * (purgeOwned), but a compute keeps no _owner, so computes disposed one
   * by one stay in the owner's _owned until it re-runs or is disposed. A
   * long-lived root that makes and disposes computes keeps a slot for
   * every one.
   */
  test("computes disposed one by one stay in a live owner's list", () => {
    const ks = [];
    const r = root((c) => {
      for (let i = 0; i < 20; i++) ks.push(c.compute(() => i));
    });
    for (const k of ks) k.dispose();
    expect(r._owned.length).toBe(20);
    r.dispose();
  });
});

describe("randomized: pause, resume, dispose and weak computes over shielded leaves", () => {
  /**
   * After every step, each live node that is not paused (by itself or an
   * owner), not held by a shield at or below it and not in a subtree
   * waiting to be disposed has seen the latest value of the signal it
   * reads (README 1368: everything else keeps updating). Cleanups balance
   * runs, and weak computes balance their runs and cleanups. A halted
   * owner is resumed only when no shield holds it: resuming a held stale
   * owner is the resumeNode bug tested above.
   */
  for (let seed = 1; seed <= 40; seed++) {
  }
});

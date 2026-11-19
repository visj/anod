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

/** A spawn that shields and waits on `promise`. */
function shielded(c, promise, log, name) {
  return c.spawn(async (c) => {
    c.shield();
    if (log) c.cleanup(() => log.push("clean:" + name));
    await c.suspend(promise);
    if (log) log.push("end:" + name);
  });
}

describe("teardown re-entrancy", () => {
  test("a child's cleanup that writes a sibling's dep during root dispose: the sibling never runs again", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("A" + c.val(s)));
      c.effect((c) => {
        c.cleanup(() => s.set(1));
      });
    });
    const out = c.effect((c) => log.push("out" + c.val(s)));
    r.dispose();
    expect(log).toEqual(["A0", "out0", "out1"]);
    out.dispose();
  });

  test("an effect's cleanup that writes its own dep on re-run: the run reads the old value, then one more run", () => {
    const s = signal(0);
    const s2 = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const a = c.val(s);
        const b = c.val(s2);
        log.push(a + ":" + b);
        c.cleanup(() => s2.set(a + 1));
      });
    });
    s.set(1);
    expect(log).toEqual(["0:0", "1:0", "1:1", "1:2"]);
    r.dispose();
  });

  test("batch() inside a cleanup during an idle dispose: one flush for both writes", () => {
    const a = signal(0);
    const b = signal(0);
    const log = [];
    const r = root((c) => {
      c.cleanup(() =>
        batch(() => {
          a.set(1);
          b.set(1);
        })
      );
    });
    const out = c.effect((c) => log.push(c.val(a) + c.val(b)));
    r.dispose();
    expect(log).toEqual([0, 2]);
    out.dispose();
  });

  test("a cleanup disposing an unrelated root: its cleanups run once, inside the same teardown", () => {
    const log = [];
    const other = root((c) => {
      c.cleanup(() => log.push("other"));
      c.effect((c) => c.cleanup(() => log.push("other-child")));
    });
    const r = root((c) => {
      c.cleanup(() => {
        other.dispose();
        log.push("after-call");
      });
    });
    r.dispose();
    expect(other.is(DISPOSED)).toBe(true);
    expect(log.filter((x) => x === "other").length).toBe(1);
    expect(log.filter((x) => x === "other-child").length).toBe(1);
    sanity();
  });

  test("a cleanup pausing another root before writing: that root's effect waits for resume", () => {
    const s = signal(0);
    const log = [];
    const other = root((c) => {
      c.effect((c) => log.push("o" + c.val(s)));
    });
    const r = root((c) => {
      c.cleanup(() => {
        other.pause();
        s.set(1);
      });
    });
    r.dispose();
    expect(log).toEqual(["o0"]);
    other.resume();
    expect(log).toEqual(["o0", "o1"]);
    other.dispose();
  });

  test("a cleanup that resumes a paused root: it catches up once the teardown is done", () => {
    const s = signal(0);
    const log = [];
    const other = root((c) => {
      c.effect((c) => log.push("o" + c.val(s)));
    });
    other.pause();
    s.set(1);
    const r = root((c) => {
      c.cleanup(() => other.resume());
    });
    r.dispose();
    expect(log).toEqual(["o0", "o1"]);
    other.dispose();
  });

  test("a cleanup creating a root and an unowned effect: both outlive the teardown", () => {
    const s = signal(0);
    const log = [];
    let inner;
    let free;
    const r = root((rc) => {
      rc.effect((ec) => ec.cleanup(() => log.push("child")));
      rc.cleanup(() => {
        inner = root((c) => {
          c.effect((c) => log.push("inner" + c.val(s)));
        });
        free = c.effect((c) => log.push("free" + c.val(s)));
      });
    });
    r.dispose();
    expect(log).toEqual(["child", "inner0", "free0"]);
    s.set(1);
    expect(log).toEqual(["child", "inner0", "free0", "inner1", "free1"]);
    inner.dispose();
    free.dispose();
    s.set(2);
    expect(log.length).toBe(5);
  });

  test("creating a child on the disposed owner from its own cleanup throws, and the teardown still finishes", () => {
    const log = [];
    let err = null;
    const r = root((c) => {
      c.effect((c) => c.cleanup(() => log.push("child")));
      c.cleanup(() => {
        try {
          c.effect(() => log.push("new"));
        } catch (e) {
          err = e;
        }
        log.push("root");
      });
    });
    r.dispose();
    expect(err).not.toBe(null);
    expect(log).toEqual(["child", "root"]);
    sanity();
  });

  /**
   * FAILS. README 685: "The nodes an effect or root created are disposed
   * before its own cleanups run, both on re-run and on dispose." Here a
   * child's cleanup creates a node on the re-running owner (through the
   * owner's context, which is not disposed on a re-run). clearOwned()
   * (src/internal.js ~4234) snapshots `count = owned.length` and then
   * pops: the node added by the cleanup is popped instead of the oldest
   * child, which is left in `_owned`, alive. It reacts to changes as a
   * stray child of the new run, and is only disposed by the next
   * teardown. Pre-existing on a9865f8 (clearOwned is unchanged).
   */
  test("a child's cleanup that creates a node on the re-running owner does not keep an old child alive", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        const oc = c;
        c.effect((c) => {
          log.push("A" + v + ":" + c.val(t));
          c.cleanup(() => log.push("cleanA" + v));
        });
        c.effect((c) => {
          c.cleanup(() => {
            if (v === 0) {
              oc.compute(() => log.push("N"));
            }
          });
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["A0:0", "N", "cleanA0", "A1:0"]);
    log.length = 0;
    t.set(1);
    /** A1 re-runs, after its own cleanup; the old child is gone. */
    expect(log).toEqual(["cleanA1", "A1:1"]);
    r.dispose();
    expect(log).toEqual(["cleanA1", "A1:1", "cleanA1"]);
  });

  /**
   * Current behaviour, documented: a node the owner's own cleanup creates
   * on a re-run is owned by the new run, and torn down by the next
   * teardown (cleanups run after the children are disposed).
   */
  test("a node created by the owner's own cleanup on a re-run belongs to the next run", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.cleanup(() => {
          /** On dispose the owner is disposed already: creating would throw. */
          if (c.is(DISPOSED)) return;
          c.effect((c) => {
            log.push("N" + v + ":" + c.val(t));
            c.cleanup(() => log.push("cleanN" + v));
          });
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["N0:0"]);
    t.set(1);
    expect(log).toEqual(["N0:0", "cleanN0", "N0:1"]);
    log.length = 0;
    s.set(2);
    expect(log).toEqual(["cleanN0", "N1:1"]);
    r.dispose();
    expect(log).toEqual(["cleanN0", "N1:1", "cleanN1"]);
  });

  /** On a re-run, the nested cleanup is registered before the new run's own, so it runs after them. */
  test("a cleanup registering a cleanup during dispose runs it at once; on re-run it waits for the next teardown", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.cleanup(() => {
          log.push("c" + v);
          c.cleanup(() => log.push("cc" + v));
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["c0"]);
    r.dispose();
    expect(log).toEqual(["c0", "c1", "cc1", "cc0"]);
  });

  test("a finalizer of an interrupted run that creates a child: the child is torn down with that run", async () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        const v = c.val(s);
        c.finalize(() => {
          if (v !== 0) return;
          c.effect((c) => {
            log.push("F" + v);
            c.cleanup(() => log.push("cleanF" + v));
          });
        });
        await c.suspend(new Promise(() => {}));
      });
    });
    s.set(1);
    expect(log).toEqual(["F0", "cleanF0"]);
    r.dispose();
    expect(log).toEqual(["F0", "cleanF0"]);
  });

  test("a cleanup disposing the owner of the node being torn down on re-run", () => {
    const s = signal(0);
    const log = [];
    let outer;
    const r = root((c) => {
      outer = c.effect((c) => {
        c.cleanup(() => log.push("outer"));
        c.effect((c) => {
          const v = c.val(s);
          log.push("inner" + v);
          c.cleanup(() => {
            log.push("cleanInner" + v);
            outer.dispose();
          });
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["inner0", "cleanInner0", "inner1", "cleanInner1", "outer"]);
    expect(outer.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(log.length).toBe(5);
    r.dispose();
    sanity();
  });

  test("an effect disposes its owner during its own run, then creates a child: the child is torn down too", () => {
    const s = signal(0);
    const log = [];
    let outer;
    const r = root((c) => {
      outer = c.effect((c) => {
        c.effect((c) => {
          if (c.val(s) === 1) {
            outer.dispose();
            c.effect((c) => {
              log.push("late");
              c.cleanup(() => log.push("cleanLate"));
            });
          }
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["late", "cleanLate"]);
    r.dispose();
  });
});

describe("dispose() vs dispose(true)", () => {
  test("dispose(true) without any shield inside a batch: cleanups once, the batched write skips the tree", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        log.push("e" + c.val(s));
        c.cleanup(() => log.push("clean"));
      });
    });
    batch(() => {
      s.set(1);
      r.dispose(true);
    });
    expect(log).toEqual(["e0", "clean"]);
  });

  test("dispose(true) from a finalizer of the last shield of a waiting disposal: one teardown", async () => {
    const d = deferred();
    const log = [];
    let r;
    r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.shield();
        c.cleanup(() => log.push("spawn"));
        c.finalize(() => {
          log.push("fin");
          r.dispose(true);
        });
        await c.suspend(d.promise);
        log.push("end");
      });
    });
    r.dispose();
    expect(r.is(DISPOSED)).toBe(false);
    d.resolve();
    await settle();
    expect(log).toEqual(["end", "fin", "spawn", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("dispose(true) of one shielded spawn keeps a waiting root held by another shield", async () => {
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    let s1;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      s1 = shielded(c, d1.promise, log, "s1");
      shielded(c, d2.promise, log, "s2");
    });
    r.dispose();
    s1.dispose(true);
    expect(log).toEqual(["clean:s1"]);
    expect(r.is(DISPOSED)).toBe(false);
    d1.resolve();
    await settle();
    expect(log).toEqual(["clean:s1"]);
    d2.resolve();
    await settle();
    expect(log).toEqual(["clean:s1", "end:s2", "clean:s2", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("dispose(true) of a middle owner with nested shields: inner cleanups first, each once", async () => {
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    let mid;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      mid = c.effect((c) => {
        c.cleanup(() => log.push("mid"));
        c.spawn(async (c) => {
          c.shield();
          c.cleanup(() => log.push("outerSpawn"));
          c.spawn(async (c) => {
            c.shield();
            c.cleanup(() => log.push("innerSpawn"));
            await c.suspend(d2.promise);
            log.push("innerEnd");
          });
          await c.suspend(d1.promise);
          log.push("outerEnd");
        });
      });
    });
    mid.dispose(true);
    expect(log).toEqual(["innerSpawn", "outerSpawn", "mid"]);
    d1.resolve();
    d2.resolve();
    await settle();
    expect(log).toEqual(["innerSpawn", "outerSpawn", "mid"]);
    r.dispose();
    expect(log).toEqual(["innerSpawn", "outerSpawn", "mid", "root"]);
  });

  test("dispose(true) of a frozen sibling (not shielded) while the root waits disposes it now, once", async () => {
    const d = deferred();
    const log = [];
    let sib;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      sib = c.effect((c) => c.cleanup(() => log.push("sib")));
      shielded(c, d.promise, log, "s");
    });
    r.dispose();
    sib.dispose(true);
    expect(log).toEqual(["sib"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["sib", "end:s", "clean:s", "root"]);
  });

  test("dispose() of a node whose dispose(true) already ran is a no-op", async () => {
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      shielded(c, new Promise(() => {}), log, "s");
    });
    r.dispose(true);
    r.dispose();
    r.dispose(true);
    expect(log).toEqual(["clean:s", "root"]);
  });

  test("dispose(true) inside a cleanup of another tree's plain dispose", async () => {
    const log = [];
    const shieldedRoot = root((c) => {
      c.cleanup(() => log.push("sr"));
      shielded(c, new Promise(() => {}), log, "s");
    });
    const r = root((c) => {
      c.cleanup(() => {
        shieldedRoot.dispose(true);
        log.push("r");
      });
    });
    r.dispose();
    expect(log).toEqual(["clean:s", "sr", "r"]);
    expect(shieldedRoot.is(DISPOSED)).toBe(true);
    sanity();
  });
});

describe("disposed in the middle of its own run", () => {
  /**
   * FAILS. README 163 (a root disposes what it owns) and the garbage
   * contract (test/garbage.test.js: "Disposing c1 unlinks it from s1,
   * which then holds no reference to it"). dispose(true) tears the tree
   * down synchronously, so an effect of the tree that calls it is
   * disposed while its fn is still on the stack. EffectProto._update
   * (src/internal.js ~3430-3460) then reconciles the run's deps without
   * checking FLAG_DISPOSED: patchDeps connects the deps read after the
   * dispose, so the disposed effect stays in `a`'s subscriber list for
   * good (nothing ever unlinks a disposed receiver). Pre-existing on
   * a9865f8 (forceDispose and the same reconcile are there).
   * Uses src internals (_sub1/_subs): run with --conditions=src.
   */
  test("an effect disposed by dispose(true) mid re-run does not stay subscribed to what it reads after", () => {
    const s = signal(0);
    const a = signal(0);
    const log = [];
    let r;
    r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
      c.effect((c) => {
        const v = c.val(s);
        if (v === 1) {
          r.dispose(true);
          c.val(a);
          log.push("after");
        }
      });
    });
    s.set(1);
    expect(log).toEqual(["after"]);
    expect(r.is(DISPOSED)).toBe(true);
    expect(a._sub1 === null && (a._subs === null || a._subs.length === 0)).toBe(true);
    expect(s._sub1 === null && (s._subs === null || s._subs.length === 0)).toBe(true);
  });

  /**
   * FAILS. Same, for a first run: the deps read before the dispose are on
   * DSTACK, and the setup branch of EffectProto._update connects them
   * after the fn returns, to a node that is disposed. Pre-existing on
   * a9865f8.
   */
  test("an effect disposed by dispose(true) in its first run does not stay subscribed to what it read before", () => {
    const a = signal(0);
    const b = signal(0);
    const r = root((rc) => {
      rc.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
      rc.effect((c) => {
        c.val(a);
        c.val(b);
        rc.dispose(true);
      });
    });
    expect(r.is(DISPOSED)).toBe(true);
    expect(a._sub1 === null && (a._subs === null || a._subs.length === 0)).toBe(true);
    expect(b._sub1 === null && (b._subs === null || b._subs.length === 0)).toBe(true);
  });

  /** FAILS. Same, for a compute (ComputeProto._update reconciles too). Pre-existing on a9865f8. */
  test("a compute disposed by dispose(true) mid re-run does not stay subscribed", () => {
    const s = signal(0);
    const a = signal(0);
    const log = [];
    let r;
    r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
      const k = c.compute((c) => {
        const v = c.val(s);
        if (v === 1) {
          r.dispose(true);
          c.val(a);
        }
        return v;
      });
      c.effect((c) => log.push("E" + c.val(k)));
    });
    s.set(1);
    expect(log).toEqual(["E0"]);
    expect(a._sub1 === null && (a._subs === null || a._subs.length === 0)).toBe(true);
  });

  /** FAILS. Same, for an action (ActionProto._update reconciles too). Pre-existing on a9865f8. */
  test("an action disposed by dispose(true) mid re-run does not stay subscribed", () => {
    const s = signal(0);
    const a = signal(0);
    let r;
    r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
      c.action((c) => {
        if (c.val(s) === 1) {
          r.dispose(true);
          c.val(a);
        }
      });
    });
    s.set(1);
    expect(r.is(DISPOSED)).toBe(true);
    expect(a._sub1 === null && (a._subs === null || a._subs.length === 0)).toBe(true);
  });

  test("an effect disposed by dispose(true) mid-run: its own cleanup runs at once, later cleanups run when registered", () => {
    const s = signal(0);
    const log = [];
    let r;
    r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(new Promise(() => {}));
      });
      c.effect((c) => {
        const v = c.val(s);
        c.cleanup(() => log.push("clean" + v));
        if (v === 1) {
          r.dispose(true);
          log.push("after");
          c.cleanup(() => log.push("late"));
        }
      });
    });
    s.set(1);
    expect(log).toEqual(["clean0", "clean1", "after", "late"]);
    sanity();
  });
});

describe("shields under shields", () => {
  test("nested shields, inner ends first: the owner re-runs once, after the outer", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("A" + v);
        if (v === 0) {
          c.spawn(async (c) => {
            c.shield();
            c.spawn(async (c) => {
              c.shield();
              await c.suspend(d2.promise);
              log.push("inner");
            });
            await c.suspend(d1.promise);
            log.push("outer");
          });
        }
      });
    });
    s.set(1);
    d2.resolve();
    await settle();
    expect(log).toEqual(["A0", "inner"]);
    d1.resolve();
    await settle();
    expect(log).toEqual(["A0", "inner", "outer", "A1"]);
    r.dispose();
  });

  test("nested shields, outer ends first: the owner re-runs once, after the inner", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("A" + v);
        if (v === 0) {
          c.spawn(async (c) => {
            c.shield();
            c.spawn(async (c) => {
              c.shield();
              await c.suspend(d2.promise);
              log.push("inner");
            });
            await c.suspend(d1.promise);
            log.push("outer");
          });
        }
      });
    });
    s.set(1);
    d1.resolve();
    await settle();
    expect(log).toEqual(["A0", "outer"]);
    d2.resolve();
    await settle();
    expect(log).toEqual(["A0", "outer", "inner", "A1"]);
    r.dispose();
  });

  test("two stale owners on the path: the top one re-runs once, the middle one is replaced without running", async () => {
    const a = signal(0);
    const b = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const va = c.val(a);
        log.push("A" + va);
        c.effect((c) => {
          const vb = c.val(b);
          log.push("B" + va + vb);
          if (va === 0 && vb === 0) {
            c.spawn(async (c) => {
              c.shield();
              await c.suspend(d.promise);
            });
          }
        });
      });
    });
    b.set(1);
    a.set(1);
    expect(log).toEqual(["A0", "B00"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["A0", "B00", "A1", "B11"]);
    r.dispose();
  });

  test("only the middle owner stale: it re-runs once and the top does not", async () => {
    const a = signal(0);
    const b = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const va = c.val(a);
        log.push("A" + va);
        c.effect((c) => {
          const vb = c.val(b);
          log.push("B" + vb);
          if (vb === 0) {
            c.spawn(async (c) => {
              c.shield();
              await c.suspend(d.promise);
            });
          }
        });
      });
    });
    b.set(1);
    d.resolve();
    await settle();
    expect(log).toEqual(["A0", "B0", "B1"]);
    r.dispose();
  });

  test("a stale owner paused by the user during a shield: release does not run it, resume does once", async () => {
    const a = signal(0);
    const d = deferred();
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        const va = c.val(a);
        log.push("A" + va);
        if (va === 0) {
          c.spawn(async (c) => {
            c.shield();
            await c.suspend(d.promise);
            log.push("end");
          });
        }
      });
    });
    a.set(1);
    A.pause();
    d.resolve();
    await settle();
    expect(log).toEqual(["A0", "end"]);
    A.resume();
    expect(log).toEqual(["A0", "end", "A1"]);
    A.resume();
    expect(log).toEqual(["A0", "end", "A1"]);
    r.dispose();
  });

  test("a shield in a grandchild holds every owner: siblings at each level keep updating", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        log.push("A" + c.val(s));
        c.effect((c) => {
          log.push("B" + c.val(s));
          c.spawn(async (c) => {
            const v = c.val(s);
            if (v === 0) {
              c.shield();
              await c.suspend(d.promise);
            }
          });
        });
        c.effect((c) => log.push("Bsib"));
      });
      c.effect((c) => log.push("Asib" + c.val(s)));
    });
    log.length = 0;
    s.set(1);
    expect(log).toEqual(["Asib1"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["Asib1", "A1", "B1", "Bsib"]);
    r.dispose();
  });

  test("a middle owner disposed while held, with a stale owner above: torn down once, then the owner re-runs once", async () => {
    const a = signal(0);
    const d = deferred();
    const log = [];
    let B;
    const r = root((c) => {
      c.effect((c) => {
        const va = c.val(a);
        log.push("A" + va);
        B = c.effect((c) => {
          c.cleanup(() => log.push("cleanB" + va));
          if (va === 0) {
            c.spawn(async (c) => {
              c.shield();
              c.cleanup(() => log.push("cleanS"));
              await c.suspend(d.promise);
            });
          }
        });
      });
    });
    const B0 = B;
    B0.dispose();
    a.set(1);
    expect(log).toEqual(["A0"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["A0", "cleanS", "cleanB0", "A1"]);
    r.dispose();
    expect(log).toEqual(["A0", "cleanS", "cleanB0", "A1", "cleanB1"]);
  });

  test("dispose(true) of the only held child of a waiting root tears the whole root down now", async () => {
    const log = [];
    let mid;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.effect((c) => c.cleanup(() => log.push("first")));
      mid = c.effect((c) => {
        c.cleanup(() => log.push("mid"));
        shielded(c, new Promise(() => {}), log, "s");
      });
      c.effect((c) => c.cleanup(() => log.push("last")));
    });
    r.dispose();
    expect(log).toEqual([]);
    mid.dispose(true);
    expect(r.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["clean:s", "mid", "last", "first", "root"]);
  });

  test("refresh() of an owner held by a shield runs it once after the shield ends", async () => {
    const d = deferred();
    const log = [];
    let A;
    let n = 0;
    const r = root((c) => {
      A = c.effect((c) => {
        const me = ++n;
        log.push("A" + me);
        if (me === 1) shielded(c, d.promise, log, "s");
      });
    });
    A.refresh();
    A.refresh();
    expect(log).toEqual(["A1"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["A1", "end:s", "clean:s", "A2"]);
    r.dispose();
  });

  test("refresh() of a node in a frozen subtree does not run it", async () => {
    const d = deferred();
    const log = [];
    let E;
    let K;
    const r = root((c) => {
      E = c.effect(() => log.push("E"));
      K = c.compute(() => log.push("K"), void 0, EAGER);
      c.action(() => log.push("act"));
      shielded(c, d.promise, null, "s");
    });
    r.dispose();
    E.refresh();
    K.refresh();
    expect(log).toEqual(["E", "K", "act"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["E", "K", "act"]);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("a sync shielded child that refreshes its owner: the owner re-runs once, after the child's run", () => {
    const log = [];
    let n = 0;
    const r = root((c) => {
      c.effect((c) => {
        const me = ++n;
        log.push("A" + me);
        const oc = c;
        c.effect((c) => {
          c.shield();
          log.push("child" + me);
          if (me === 1) oc.refresh();
          log.push("childEnd" + me);
        });
      });
    });
    expect(log).toEqual(["A1", "child1", "childEnd1", "A2", "child2", "childEnd2"]);
    r.dispose();
  });

  test("a root created by a shielded continuation during a waiting disposal is independent and not frozen", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let inner;
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
        inner = root((c) => {
          c.effect((c) => log.push("inner" + c.val(s)));
        });
        s.set(1);
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["inner0", "inner1"]);
    s.set(2);
    expect(log).toEqual(["inner0", "inner1", "inner2"]);
    inner.dispose();
  });

  test("dispose(true) at idle: the writes of every cleanup land once the whole teardown is done", () => {
    const a = signal(0);
    const b = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => c.cleanup(() => a.set(1)));
      c.effect((c) => c.cleanup(() => batch(() => b.set(1))));
      shielded(c, new Promise(() => {}), null, "s");
    });
    const out = c.effect((c) => log.push(c.val(a) + ":" + c.val(b)));
    r.dispose(true);
    expect(log).toEqual(["0:0", "1:1"]);
    out.dispose();
  });

  test("c.shield() in a finalizer of a completed run does not lock the node", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        log.push("A" + c.val(s));
        c.finalize(() => c.shield());
      });
    });
    s.set(1);
    expect(log).toEqual(["A0", "A1"]);
    r.dispose();
    expect(A.is(DISPOSED)).toBe(true);
  });

  test("a shield released from a cleanup of another tree replays the owner in that flush", async () => {
    const s = signal(0);
    const log = [];
    let release;
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("A" + v);
        if (v === 0) {
          c.spawn((c) => {
            c.shield();
            c.suspend((res) => {
              release = res;
            });
          });
        }
      });
    });
    s.set(1);
    expect(log).toEqual(["A0"]);
    const other = root((c) => c.cleanup(() => release(1)));
    other.dispose();
    expect(log).toEqual(["A0", "A1"]);
    r.dispose();
  });

  test("dispose() of the root from inside its shielded spawn's continuation waits for that run", async () => {
    const d = deferred();
    const log = [];
    let r;
    r = root((c) => {
      c.cleanup(() => log.push("root"));
      c.spawn(async (c) => {
        c.shield();
        c.cleanup(() => log.push("spawn"));
        await c.suspend(d.promise);
        r.dispose();
        log.push("after-dispose");
        await c.suspend(tick());
        log.push("still-running");
      });
    });
    d.resolve();
    await settle();
    await settle();
    expect(log).toEqual(["after-dispose", "still-running", "spawn", "root"]);
  });
});

describe("pause / resume during a flush", () => {
  test("an earlier effect pausing a root whose effect is queued later: it does not run until resume", () => {
    const s = signal(0);
    const log = [];
    let other;
    /** Subscribed first, so it runs first in the pass. */
    const r = root((c) => {
      c.effect((c) => {
        if (c.val(s) === 1) other.pause();
      });
    });
    other = root((c) => {
      c.effect((c) => log.push("o" + c.val(s)));
    });
    s.set(1);
    expect(log).toEqual(["o0"]);
    other.resume();
    expect(log).toEqual(["o0", "o1"]);
    s.set(2);
    expect(log).toEqual(["o0", "o1", "o2"]);
    r.dispose();
    other.dispose();
  });

  test("pause and resume of the same root by two effects in one flush: its effect runs once", () => {
    const s = signal(0);
    const log = [];
    let other;
    const r = root((c) => {
      c.effect((c) => {
        if (c.val(s) === 1) other.pause();
      });
      other = root((c) => {
        c.effect((c) => log.push("o" + c.val(s)));
      });
      c.effect((c) => {
        if (c.val(s) === 1) other.resume();
      });
    });
    s.set(1);
    expect(log).toEqual(["o0", "o1"]);
    s.set(2);
    expect(log).toEqual(["o0", "o1", "o2"]);
    r.dispose();
    other.dispose();
  });

  test("an effect pausing its own owner mid-flush: the owner's later children do not run", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        c.effect((c) => {
          if (c.val(s) === 1) A.pause();
          log.push("x" + c.val(s));
        });
        c.effect((c) => log.push("y" + c.val(s)));
      });
    });
    s.set(1);
    expect(log).toEqual(["x0", "y0", "x1"]);
    A.resume();
    expect(log).toEqual(["x0", "y0", "x1", "y1"]);
    r.dispose();
  });

  test("resume() inside a batch with the write: the effect runs once with the batched value", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push(c.val(s)));
    });
    r.pause();
    s.set(1);
    batch(() => {
      r.resume();
      s.set(2);
      s.set(3);
    });
    expect(log).toEqual([0, 3]);
    r.dispose();
  });

  test("pause() inside a cleanup of the node's own re-run keeps the new run, then waits", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        const v = c.val(s);
        log.push(v);
        c.cleanup(() => {
          if (v === 0) A.pause();
        });
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual([0, 1]);
    A.resume();
    expect(log).toEqual([0, 1, 2]);
    r.dispose();
  });

  test("pause() of a disposed node and resume() after are no-ops", () => {
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect(() => log.push("A"));
    });
    A.dispose();
    A.pause();
    A.resume();
    r.pause();
    r.dispose();
    r.resume();
    expect(log).toEqual(["A"]);
    sanity();
  });

  test("a paused root with an EAGER compute: the compute keeps running, its reader waits", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      const k = c.compute((c) => {
        log.push("k" + c.val(s));
        return c.val(s);
      }, void 0, EAGER);
      c.effect((c) => log.push("e" + c.val(k)));
    });
    r.pause();
    s.set(1);
    expect(log).toEqual(["k0", "e0", "k1"]);
    r.resume();
    expect(log).toEqual(["k0", "e0", "k1", "e1"]);
    r.dispose();
  });

  test("a paused effect read nothing changed: resume runs nothing, a later change runs it once", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("e" + c.val(s)));
    });
    r.pause();
    t.set(1);
    r.resume();
    s.set(1);
    expect(log).toEqual(["e0", "e1"]);
    r.dispose();
  });

  /**
   * FAILS. README 1080: after c.fatal(x) "the tree is ended already, and
   * nothing in it runs again". killTree() pauses the tree and queues its
   * disposal for the next pass. A resume() of that root from another tree
   * in the same pass is let through: RootProto.resume / resumeNode
   * (src/internal.js ~1916) only refuse a subtree frozen by a waiting
   * disposal (isFrozen), not a killed one (isKilled), so a stale effect of
   * the dead tree is queued and runs in the same pass, before the
   * disposal. Pre-existing on a9865f8 (same resume, killTree pauses).
   */
  test("resume() of a tree ended by c.fatal() in the same flush does not run anything in it", () => {
    const s = signal(0);
    const log = [];
    let r1;
    r1 = root((c) => {
      c.effect((c) => {
        c.effect(() => {});
        if (c.val(s) === 1) c.fatal("dead");
      });
      c.effect((c) => log.push("E3:" + c.val(s)));
    });
    const r2 = root((c) => {
      c.effect((c) => {
        c.effect(() => {});
        if (c.val(s) === 1) r1.resume();
      });
    });
    let thrown = null;
    try {
      s.set(1);
    } catch (e) {
      thrown = e;
    }
    expect(thrown && thrown.errors).toEqual(["dead"]);
    expect(r1.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["E3:0"]);
    r2.dispose();
    sanity();
  });

  /**
   * Question (documented as current behaviour): code that catches the
   * FATAL of its own c.fatal() and creates nodes on the dead tree gets
   * them created and run once (they are torn down with the tree). README
   * 1080: "catching that changes nothing: the tree is ended already, and
   * nothing in it runs again". A subtree waiting to be disposed freezes
   * such children (makeEffect's isFrozen check); a killed one does not.
   */
  test("a node created on a tree after catching its c.fatal() runs its first run", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        if (c.val(s) === 1) {
          try {
            c.fatal("dead");
          } catch (e) {}
          c.effect((c) => log.push("new:" + c.val(s)));
        }
      });
    });
    let thrown = null;
    try {
      s.set(1);
    } catch (e) {
      thrown = e;
    }
    expect(thrown && thrown.errors).toEqual(["dead"]);
    expect(log).toEqual(["new:1"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  test("pause of the root from a child's cleanup during the root's sibling re-run", () => {
    const s = signal(0);
    const log = [];
    let r;
    r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.effect((c) => {
          c.cleanup(() => {
            if (v === 0) r.pause();
          });
        });
      });
      c.effect((c) => log.push("sib" + c.val(s)));
    });
    s.set(1);
    // The pause lands while the flush runs: the sibling, queued in the same
    // pass, waits.
    expect(log).toEqual(["sib0"]);
    r.resume();
    expect(log).toEqual(["sib0", "sib1"]);
    r.dispose();
  });
});

describe("disposal while running", () => {
  test("an owner disposed by its child's run: the child finishes, nothing in the tree runs after", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        c.cleanup(() => log.push("cleanA"));
        c.effect((c) => {
          const v = c.val(s);
          if (v === 1) {
            A.dispose();
            log.push("child-after-dispose" + A.is(DISPOSED));
          }
          c.cleanup(() => log.push("cleanChild" + v));
        });
        c.effect((c) => log.push("sib" + c.val(s)));
      });
    });
    s.set(1);
    // The dispose made during the flush lands on its next pass: the sibling
    // queued in this pass still runs for the write made before it.
    expect(log).toEqual(["sib0", "cleanChild0", "child-after-disposefalse", "sib1", "cleanChild1", "cleanA"]);
    r.dispose();
  });

  test("a compute disposing its owner effect while the effect reads it", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        const k = c.compute((c) => {
          if (c.val(s) === 1) A.dispose();
          return c.val(s);
        });
        log.push("A" + c.val(k));
        c.cleanup(() => log.push("cleanA"));
      });
    });
    s.set(1);
    expect(A.is(DISPOSED)).toBe(true);
    // Once for the re-run the compute's change caused, once for the disposal.
    expect(log.filter((x) => x === "cleanA").length).toBe(2);
    s.set(2);
    expect(log.filter((x) => x.startsWith("A")).every((x) => x !== "A2")).toBe(true);
    r.dispose();
    sanity();
  });

  test("dispose of the root at idle from a promise callback while a sync effect is not running", async () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        log.push("e" + c.val(s));
        c.cleanup(() => log.push("clean"));
      });
    });
    await tick().then(() => {
      batch(() => {
        s.set(1);
        r.dispose();
        s.set(2);
      });
    });
    expect(log).toEqual(["e0", "clean"]);
  });

  test("an effect that disposes itself and then throws: owner's handler sees it once, cleanups once", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      c.recover((e) => log.push("rec:" + e.error));
      A = c.effect((c) => {
        c.cleanup(() => log.push("clean"));
        if (c.val(s) === 1) {
          A.dispose();
          throw "boom";
        }
      });
    });
    s.set(1);
    expect(log).toEqual(["clean", "rec:boom", "clean"]);
    expect(A.is(DISPOSED)).toBe(true);
    r.dispose();
    expect(log).toEqual(["clean", "rec:boom", "clean"]);
  });
});

describe("weak computes", () => {
  test("a weak compute that loses its reader and gains another in one batch: cleanups balance", () => {
    const flip = signal(false);
    const s = signal(1);
    const log = [];
    let runs = 0;
    const r = root((c) => {
      const w = c.compute((c) => {
        runs++;
        const v = c.val(s);
        c.cleanup(() => log.push("clean" + v));
        return v * 10;
      }, void 0, WEAK);
      c.effect((c) => {
        if (!c.val(flip)) log.push("A" + c.val(w));
      });
      c.effect((c) => {
        if (c.val(flip)) log.push("B" + c.val(w));
      });
    });
    expect(log).toEqual(["A10"]);
    flip.set(true);
    // A drops w first (it runs first), B reads it again.
    expect(log.filter((x) => x.startsWith("clean")).length).toBe(runs - 1);
    expect(log[log.length - 1]).toBe("B10");
    r.dispose();
    expect(log.filter((x) => x.startsWith("clean")).length).toBe(runs);
  });

  test("a weak compute released and disposed in the same transaction runs its cleanups once", () => {
    const s = signal(0);
    const log = [];
    let w;
    let reader;
    const r = root((c) => {
      w = c.compute((c) => {
        c.cleanup(() => log.push("clean"));
        return c.val(s);
      }, void 0, WEAK);
      reader = c.effect((c) => c.val(w));
    });
    batch(() => {
      reader.dispose();
      w.dispose();
    });
    expect(log).toEqual(["clean"]);
    r.dispose();
    expect(log).toEqual(["clean"]);
  });

  test("a weak compute whose release cleanup disposes the reader's root", () => {
    const flip = signal(true);
    const log = [];
    let r;
    r = root((c) => {
      c.cleanup(() => log.push("root"));
      const w = c.compute((c) => {
        c.cleanup(() => {
          log.push("release");
          r.dispose();
        });
        return 1;
      }, void 0, WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
        log.push("e");
      });
    });
    flip.set(false);
    expect(log).toEqual(["e", "e", "release", "root"]);
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });

  /**
   * Question (documented as current behaviour): a released weak compute
   * keeps its own dep links (it is only marked stale), so a weak compute
   * it reads keeps a subscriber and is not released. In a chain of weak
   * computes only the top one releases its memory.
   */
  test("a weak compute read only by a weak compute that is released: the inner one keeps its value", () => {
    const flip = signal(true);
    const s = signal(1);
    const log = [];
    const r = root((c) => {
      const w = c.compute((c) => {
        const v = c.val(s);
        c.cleanup(() => log.push("w" + v));
        return v;
      }, void 0, WEAK);
      const mid = c.compute((c) => {
        const v = c.val(w) + 1;
        c.cleanup(() => log.push("mid" + v));
        return v;
      }, void 0, WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.val(mid);
      });
    });
    flip.set(false);
    expect(log).toEqual(["mid2"]);
    r.dispose();
    expect(log).toEqual(["mid2", "w1"]);
  });

  test("a weak compute read only through get() is never released", () => {
    const log = [];
    const r = root((c) => {
      const w = c.compute((c) => {
        c.cleanup(() => log.push("clean"));
        return 1;
      }, void 0, WEAK);
      expect(w.get()).toBe(1);
    });
    expect(log).toEqual([]);
    r.dispose();
    expect(log).toEqual(["clean"]);
  });

  test("a weak compute dropped while its owner waits on a shield releases at once", async () => {
    const flip = signal(true);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      const w = c.compute((c) => {
        c.cleanup(() => log.push("w"));
        return 1;
      }, void 0, WEAK);
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
        flip.set(false);
        log.push("end");
      });
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    // The reader effect is frozen: it does not run for flip, so w keeps it.
    expect(log).toEqual(["end", "w", "root"]);
  });

  test("a weak compute with a controller and no cleanup: its controller is aborted on release", () => {
    const flip = signal(true);
    let ctrl;
    const r = root((c) => {
      const w = c.compute((c) => {
        ctrl = c.controller();
        return 1;
      }, void 0, WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    expect(ctrl.signal.aborted).toBe(false);
    flip.set(false);
    expect(ctrl.signal.aborted).toBe(true);
    r.dispose();
  });

  test("a weak compute re-read after release in the same flush by a later effect gets a fresh controller", () => {
    const flip = signal(false);
    const ctrls = [];
    const r = root((c) => {
      const w = c.compute((c) => {
        ctrls.push(c.controller());
        return ctrls.length;
      }, void 0, WEAK);
      c.effect((c) => {
        if (!c.val(flip)) c.val(w);
      });
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    flip.set(true);
    expect(ctrls.length).toBe(2);
    expect(ctrls[0].signal.aborted).toBe(true);
    expect(ctrls[1].signal.aborted).toBe(false);
    r.dispose();
    expect(ctrls[1].signal.aborted).toBe(true);
  });

  test("a weak EAGER compute released stays released until read: a change does not re-run it", () => {
    const flip = signal(true);
    const s = signal(0);
    let runs = 0;
    const r = root((c) => {
      const w = c.compute((c) => {
        runs++;
        return c.val(s);
      }, void 0, WEAK | EAGER);
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    expect(runs).toBe(1);
    flip.set(false);
    s.set(1);
    s.set(2);
    expect(runs).toBe(1);
    r.dispose();
  });
});

describe("EAGER computes and lifecycle", () => {
  test("an EAGER compute owned by an effect that re-runs never runs after its disposal", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const gen = c.val(s);
        c.compute((c) => {
          log.push("k" + gen + ":" + c.val(s));
          c.cleanup(() => log.push("clean" + gen));
        }, void 0, EAGER);
      });
    });
    s.set(1);
    s.set(2);
    const idx0 = log.lastIndexOf("clean0");
    const idx1 = log.lastIndexOf("clean1");
    expect(log.slice(idx0 + 1).some((x) => x.startsWith("k0"))).toBe(false);
    expect(log.slice(idx1 + 1).some((x) => x.startsWith("k1"))).toBe(false);
    // Its own re-run (the compute phase comes before the owner's level), then the disposal.
    expect(log.filter((x) => x === "clean0").length).toBe(2);
    r.dispose();
    expect(log.filter((x) => x === "clean2").length).toBe(1);
  });

  test("an EAGER compute disposed by an effect in the same flush, before the compute phase of the next pass", () => {
    const s = signal(0);
    const log = [];
    let k;
    const r = root((c) => {
      k = c.compute((c) => {
        log.push("k" + c.val(s));
        return c.val(s);
      }, void 0, EAGER);
      c.effect((c) => {
        if (c.val(s) === 1) k.dispose();
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["k0", "k1"]);
    r.dispose();
  });

  test("an EAGER compute frozen by a waiting disposal is torn down once when the shield ends", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.compute((c) => {
        log.push("k" + c.val(s));
        c.cleanup(() => log.push("cleanK"));
      }, void 0, EAGER);
      shielded(c, d.promise, log, "s");
    });
    r.dispose();
    s.set(1);
    d.resolve();
    await settle();
    expect(log).toEqual(["k0", "end:s", "clean:s", "cleanK"]);
  });

  test("an EAGER compute in a nested owner frozen by replay stays lazy and is(EAGER)", async () => {
    const s = signal(0);
    const d1 = deferred();
    const d2 = deferred();
    const log = [];
    let k;
    const r = root((c) => {
      c.effect((c) => {
        k = c.compute((c) => {
          log.push("k" + c.val(s));
          return c.val(s);
        }, void 0, EAGER);
        c.spawn(async (c) => {
          c.shield();
          await c.suspend(d1.promise);
        });
      });
      shielded(c, d2.promise, null, "s2");
    });
    r.dispose();
    d1.resolve();
    await settle();
    s.set(1);
    expect(log).toEqual(["k0"]);
    expect(k.is(EAGER)).toBe(true);
    expect(k.get()).toBe(1);
    d2.resolve();
    await settle();
    expect(r.is(DISPOSED)).toBe(true);
  });
});

describe("options and is()", () => {
  test("DEFER on an unbound effect is masked; on a bound effect it reads back", () => {
    const s = signal(0);
    let e1, e2, a1, a2;
    const r = root((c) => {
      e1 = c.effect(() => {}, DEFER);
      e2 = c.effect(s, () => {}, DEFER);
      a1 = c.action(() => {}, DEFER);
      a2 = c.action(s, () => {}, DEFER);
    });
    expect(e1.is(DEFER)).toBe(false);
    expect(e2.is(DEFER)).toBe(true);
    expect(a1.is(DEFER)).toBe(false);
    expect(a2.is(DEFER)).toBe(true);
    r.dispose();
  });

  /**
   * Question (documented as current behaviour): README 832 says "WEAK and
   * EAGER only apply to computes and tasks", and the memory rule is to
   * mask or ignore bad flags. An effect or action created with WEAK or
   * EAGER ignores them in behaviour, but is() still reads them back.
   */
  test("WEAK and EAGER passed to an effect or action are ignored in behaviour but read back by is()", () => {
    const s = signal(0);
    let e, a;
    const log = [];
    const r = root((c) => {
      e = c.effect((c) => log.push("e" + c.val(s)), WEAK | EAGER);
      a = c.action((c) => log.push("a" + c.val(s)), WEAK | EAGER);
    });
    s.set(1);
    expect(log).toEqual(["e0", "a0", "e1", "a1"]);
    expect(e.is(WEAK)).toBe(true);
    expect(a.is(EAGER)).toBe(true);
    r.dispose();
  });

  test("options survive pause, a frozen subtree, an error and disposal", async () => {
    const s = signal(0);
    const d = deferred();
    let k, e;
    const r = root((c) => {
      k = c.compute((c) => {
        if (c.val(s) === 1) throw "x";
        return 1;
      }, void 0, STABLE | WEAK | EAGER);
      e = c.effect((c) => {
        try {
          c.val(k);
        } catch (err) {}
      }, STABLE);
      shielded(c, d.promise, null, "s");
    });
    r.pause();
    s.set(1);
    expect(k.is(STABLE | WEAK | EAGER)).toBe(true);
    expect(k.is(STABLE) && k.is(WEAK) && k.is(EAGER)).toBe(true);
    r.dispose();
    expect(k.is(EAGER)).toBe(true);
    expect(e.is(STABLE)).toBe(true);
    d.resolve();
    await settle();
    expect(k.is(DISPOSED)).toBe(true);
    expect(k.is(STABLE) && k.is(WEAK) && k.is(EAGER)).toBe(false);
  });

  test("a DEFER compute created in a frozen subtree runs once when read in the shielded continuation", async () => {
    const d = deferred();
    const log = [];
    let value = null;
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
        const k = c.compute(() => {
          log.push("k");
          return 5;
        }, void 0, DEFER);
        expect(log).toEqual([]);
        value = c.val(k);
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    expect(log).toEqual(["k"]);
    expect(value).toBe(5);
    expect(r.is(DISPOSED)).toBe(true);
  });

  test("a bound DEFER effect created in a frozen subtree does not run on its dep's change", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        await c.suspend(d.promise);
        c.effect(s, (v) => log.push("e" + v), DEFER);
        c.action(s, (v) => log.push("a" + v), DEFER);
        s.set(1);
        await c.suspend(tick());
        log.push("end");
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    await settle();
    expect(log).toEqual(["end"]);
    s.set(2);
    expect(log).toEqual(["end"]);
  });

  test("a STABLE effect's owner re-run builds a fresh STABLE child that tracks again", () => {
    const a = signal(0);
    const b = signal(0);
    const which = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const w = c.val(which);
        c.effect((c) => {
          log.push(w === 0 ? "a" + c.val(a) : "b" + c.val(b));
        }, STABLE);
      });
    });
    which.set(1);
    a.set(1);
    b.set(1);
    expect(log).toEqual(["a0", "b0", "b1"]);
    r.dispose();
  });
});

describe("actions", () => {
  /**
   * Question (documented as current behaviour): a dispose() made while a
   * flush runs lands on the flush's next pass, so a node queued in the
   * same pass still runs once more after dispose() returned, though
   * is(DISPOSED) is still false then. The same holds for effects.
   */
  test("an action disposed by an earlier effect in the same pass still runs once in that pass", () => {
    const s = signal(0);
    const log = [];
    let act;
    const r = root((c) => {
      c.effect((c) => {
        if (c.val(s) === 1) act.dispose();
      });
      act = c.action((c) => log.push("a" + c.val(s)));
    });
    s.set(1);
    expect(log).toEqual(["a0", "a1"]);
    expect(act.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(log).toEqual(["a0", "a1"]);
    r.dispose();
  });

  test("an action under an owner whose re-run waits on a shield keeps reacting; the owner's re-run replaces it", async () => {
    const s = signal(0);
    const t = signal(0);
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const vt = c.val(t);
        log.push("E" + vt);
        c.action((c) => log.push("a" + vt + ":" + c.val(s)));
        if (vt === 0) shielded(c, d.promise, null, "s");
      });
    });
    t.set(1);
    s.set(1);
    expect(log).toEqual(["E0", "a0:0", "a0:1"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["E0", "a0:0", "a0:1", "E1", "a1:1"]);
    s.set(2);
    expect(log).toEqual(["E0", "a0:0", "a0:1", "E1", "a1:1", "a1:2"]);
    r.dispose();
  });

  test("an action's c.refresh() inside its own run queues exactly one more run", () => {
    const log = [];
    let n = 0;
    const r = root((c) => {
      c.action((c) => {
        n++;
        log.push(n);
        if (n === 1) c.refresh();
      });
    });
    expect(log).toEqual([1, 2]);
    r.dispose();
  });

  test("an action that throws on its first run inside a running owner goes to the owner's handler; the owner continues", () => {
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        c.recover((e) => log.push("rec:" + e.error));
        const a = c.action(() => {
          throw "bad";
        });
        log.push("after:" + a.is(DISPOSED));
      });
    });
    expect(log).toEqual(["rec:bad", "after:true"]);
    r.dispose();
  });

  test("an action paused with its root and disposed while paused: resume runs nothing", () => {
    const s = signal(0);
    const log = [];
    let act;
    const r = root((c) => {
      act = c.action((c) => log.push("a" + c.val(s)));
    });
    r.pause();
    s.set(1);
    act.dispose();
    r.resume();
    expect(log).toEqual(["a0"]);
    r.dispose();
  });

  test("an action's c.set() of a signal its owner reads re-runs the owner, which replaces the action", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const vt = c.val(t);
        log.push("E" + vt);
        c.action((c) => {
          const v = c.val(s);
          log.push("a" + vt + ":" + v);
          if (v === 1) c.set(t, 1);
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["E0", "a0:0", "a0:1", "E1", "a1:1"]);
    r.dispose();
  });
});

describe("flush ordering by level", () => {
  test("owner, child and grandchild all stale: only the owner's run happens, the subtree is rebuilt once", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("A" + v);
        c.effect((c) => {
          log.push("B" + v + ":" + c.val(s));
          c.effect((c) => {
            log.push("C" + v + ":" + c.val(s));
          });
        });
      });
    });
    log.length = 0;
    s.set(1);
    expect(log).toEqual(["A1", "B1:1", "C1:1"]);
    r.dispose();
  });

  test("a leaf effect at level 1 and a scoped effect at level 3: each runs once, with consistent values", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      const k = c.compute((c) => c.val(s) * 2);
      c.effect((c) => {
        c.effect((c) => {
          c.effect((c) => {
            log.push("deep" + c.val(s) + ":" + c.val(k));
            c.effect(() => {});
          });
        });
      });
      c.effect((c) => log.push("leaf" + c.val(k)));
    });
    log.length = 0;
    s.set(1);
    expect(log.sort()).toEqual(["deep1:2", "leaf2"]);
    r.dispose();
  });

  test("a child that writes a signal its owner reads: the owner re-runs in the next pass and replaces it", () => {
    const s = signal(0);
    const t = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const vt = c.val(t);
        log.push("A" + vt);
        c.effect((c) => {
          const v = c.val(s);
          log.push("B" + vt + ":" + v);
          if (v === 1 && vt === 0) t.set(1);
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["A0", "B0:0", "B0:1", "A1", "B1:1"]);
    r.dispose();
  });

  test("an effect created by a deep owner in the middle of a flush runs at creation, then at its level", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        c.effect((c) => {
          if (c.val(s) >= 1) {
            c.effect((c) => log.push("new" + c.val(s)));
          }
        });
      });
    });
    s.set(1);
    expect(log).toEqual(["new1"]);
    s.set(2);
    expect(log).toEqual(["new1", "new2"]);
    r.dispose();
  });
});

describe("purging disposed children", () => {
  test("children disposed one by one do not pile up in the owner's list", () => {
    const kids = [];
    let r = root((c) => {
      for (let i = 0; i < 50; i++) {
        kids.push(c.effect(() => {}));
      }
    });
    for (const k of kids) k.dispose();
    expect(r._owned.length).toBe(0);
    r.dispose();
  });

  test("a child disposed while its owner waits on a shield is purged; the teardown disposes the rest once", async () => {
    const d = deferred();
    const log = [];
    let a;
    const r = root((c) => {
      a = c.effect((c) => c.cleanup(() => log.push("a")));
      c.effect((c) => c.cleanup(() => log.push("b")));
      shielded(c, d.promise, log, "s");
    });
    r.dispose();
    a.dispose();
    expect(log).toEqual(["a"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["a", "end:s", "clean:s", "b"]);
  });

  test("a child disposed in the same flush its owner re-runs in: disposed once, owner list stays sane", () => {
    const s = signal(0);
    const log = [];
    let kid;
    let A;
    const r = root((c) => {
      /** Scoped at level 1 and subscribed first, so it runs before A. */
      c.effect((c) => {
        c.effect(() => {});
        if (c.val(s) === 1) kid.dispose();
      });
      A = c.effect((c) => {
        const v = c.val(s);
        kid = c.effect((c) => c.cleanup(() => log.push("kid" + v)));
      });
    });
    s.set(1);
    expect(log).toEqual(["kid0"]);
    s.set(2);
    expect(log).toEqual(["kid0", "kid1"]);
    expect(A._owned.length).toBe(1);
    r.dispose();
    expect(log).toEqual(["kid0", "kid1", "kid2"]);
  });

  test("a disposed compute child is purged, and the owner's re-run does not dispose it twice", () => {
    const s = signal(0);
    const log = [];
    let k;
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        k = c.compute(() => {
          c.cleanup(() => {});
          return v;
        });
        c.compute((c) => {
          c.cleanup(() => log.push("k2_" + v));
        });
      });
    });
    k.dispose();
    s.set(1);
    expect(log).toEqual(["k2_0"]);
    r.dispose();
    expect(log).toEqual(["k2_0", "k2_1"]);
  });
});

describe("controller in teardown, round 3", () => {
  test("a compute owned by an effect sees its controller aborted in its cleanup on the owner's re-run", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        c.val(s);
        c.compute((c) => {
          c.controller();
          c.cleanup(() => log.push(c.controller().signal.aborted));
        });
      });
    });
    s.set(1);
    r.dispose();
    expect(log).toEqual([true, true]);
  });

  test("an effect's finalizer of an interrupted run on dispose sees the controller aborted, and the cleanup too", async () => {
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        const ctrl = c.controller();
        c.finalize(() => log.push("fin:" + c.controller().signal.aborted + ":" + ctrl.signal.aborted));
        c.cleanup(() => log.push("clean:" + (c.controller() === ctrl)));
        await c.suspend(new Promise(() => {}));
      });
    });
    r.dispose();
    expect(log).toEqual(["fin:true:true", "clean:true"]);
  });

  test("a graceful waiting dispose: the shielded continuation's controller stays live until the teardown", async () => {
    const d = deferred();
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        c.shield();
        const ctrl = c.controller();
        c.cleanup(() => log.push("clean:" + ctrl.signal.aborted));
        await c.suspend(d.promise);
        log.push("cont:" + ctrl.signal.aborted + ":" + c.controller().signal.aborted);
      });
    });
    r.dispose();
    d.resolve();
    await settle();
    expect(log).toEqual(["cont:false:false", "clean:true"]);
  });

  test("a cleanup of a child reads its own controller as aborted while the owner re-runs", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        c.val(s);
        c.effect((c) => {
          c.cleanup(() => log.push(c.controller().signal.aborted));
        });
        c.cleanup(() => log.push("own:" + c.controller().signal.aborted));
      });
    });
    s.set(1);
    expect(log).toEqual([true, "own:true"]);
    r.dispose();
  });

  /**
   * FAILS. README 687: "A cleanup always sees c.controller().signal.aborted
   * as true." On a re-run, a child's cleanup that asks the owner for its
   * controller (the owner is not CLEANING then, the child is) finds the
   * owner's aborted controller and replaces it with a fresh one in the
   * owner's channel (controller(), src/internal.js ~2441). The owner's own
   * cleanups run next, with CLEANING = owner, and controller() returns that
   * stored, live controller as it is. Pre-existing: on a9865f8 every
   * cleanup got a live controller; b64efaa's CLEANING fix leaves this case.
   */
  test("an owner's cleanup sees its controller aborted even after a child's cleanup asked the owner for it", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.controller();
        const oc = c;
        c.effect((c) => {
          c.cleanup(() => oc.controller());
        });
        c.cleanup(() => log.push("own" + v + ":" + c.controller().signal.aborted));
      });
    });
    s.set(1);
    expect(log).toEqual(["own0:true"]);
    r.dispose();
  });

  test("a finalizer of an interrupted run that reads a sibling's controller gets a live one", async () => {
    const s = signal(0);
    const log = [];
    let sib;
    const r = root((c) => {
      c.effect((c) => {
        sib = c;
        c.controller();
      });
      c.spawn(async (c) => {
        c.val(s);
        c.finalize(() => log.push(sib.controller().signal.aborted));
        await c.suspend(new Promise(() => {}));
      });
    });
    s.set(1);
    expect(log).toEqual([false]);
    r.dispose();
  });
});

describe("batch, round 3", () => {
  test("a batch that disposes, writes and creates: the new node sees the write after the batch", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("old" + c.val(s)));
    });
    let r2;
    batch(() => {
      r.dispose();
      s.set(1);
      r2 = root((c) => {
        c.effect((c) => log.push("new" + c.val(s)));
      });
    });
    expect(log).toEqual(["old0", "new0", "new1"]);
    r2.dispose();
  });

  test("dispose() inside a batch, then pause() and resume() of the disposed root: nothing runs", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => log.push("e" + c.val(s)));
    });
    batch(() => {
      r.dispose();
      r.pause();
      s.set(1);
      r.resume();
    });
    expect(log).toEqual(["e0"]);
  });

  test("batch inside a cleanup that runs during an effect re-run: writes land in the running flush", () => {
    const s = signal(0);
    const a = signal(0);
    const b = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.cleanup(() =>
          batch(() => {
            a.set(v + 1);
            b.set(v + 1);
          })
        );
      });
      c.effect((c) => log.push(c.val(a) + ":" + c.val(b)));
    });
    s.set(1);
    expect(log).toEqual(["0:0", "1:1"]);
    r.dispose();
    // The reader is torn down by the same disposal.
    expect(log).toEqual(["0:0", "1:1"]);
  });

  test("a throw inside a batch inside a cleanup: the teardown finishes and the error surfaces once", () => {
    const log = [];
    const r = root((c) => {
      c.effect((c) =>
        c.cleanup(() => {
          batch(() => {
            throw "inner";
          });
        })
      );
      c.cleanup(() => log.push("root"));
    });
    let err = null;
    try {
      r.dispose();
    } catch (e) {
      err = e;
    }
    expect(log).toEqual(["root"]);
    expect(err && err.error).toBe("inner");
    expect(r.is(DISPOSED)).toBe(true);
    sanity();
  });
});

describe("questions, documented as current behaviour", () => {
  /**
   * Question: README 593 calls c.finalize() "guaranteed cleanup at the end
   * of the current activation", and c.cleanup() on a disposed node runs at
   * once ("the teardown it missed would have run it"). A finalizer that a
   * run registers after its node was disposed (here after a plain await)
   * is never called.
   */
  test("a finalizer registered after the node was disposed never runs (a cleanup runs at once)", async () => {
    const log = [];
    let resolve;
    const r = root((c) => {
      c.spawn(async (c) => {
        await new Promise((res) => (resolve = res));
        c.finalize(() => log.push("fin"));
        c.cleanup(() => log.push("clean"));
      });
    });
    r.dispose();
    resolve();
    await settle();
    expect(log).toEqual(["clean"]);
  });

  /**
   * Question: get() of a compute whose fn disposes its root returns null:
   * the flush that get() runs disposes the compute before get() returns
   * its value (_dispose nulls _value).
   */
  test("get() of a compute whose fn disposes its own root returns null", () => {
    let r = null;
    let k;
    r = root((c) => {
      k = c.compute(() => {
        if (r !== null) r.dispose();
        return 5;
      }, void 0, DEFER);
    });
    expect(k.get()).toBe(null);
    expect(k.is(DISPOSED)).toBe(true);
  });

  /**
   * Question: README 1369 says a disposal "waits until the activation
   * ends ... then the subtree is torn down, children first, so a cleanup
   * on the root is the 'shutdown finished' hook". A shield that starts
   * during the root's own teardown (a cleanup creates a shielded spawn on
   * a sibling not yet disposed) does not hold the root: lockPath() stops
   * at the root, whose flags were reset to FLAG_DISPOSED. The root's
   * cleanup runs first, and the sibling is torn down later.
   */
  test("a shield started by a cleanup during the root's teardown does not hold the root's cleanup", async () => {
    const log = [];
    let resolve;
    let sib;
    const r = root((c) => {
      c.cleanup(() => log.push("root"));
      sib = c.effect((c) => c.cleanup(() => log.push("sib")));
      c.effect((c) =>
        c.cleanup(() => {
          sib.spawn(async (c) => {
            c.shield();
            c.cleanup(() => log.push("late"));
            await c.suspend(new Promise((res) => (resolve = res)));
            log.push("lateEnd");
          });
        })
      );
    });
    r.dispose();
    expect(r.is(DISPOSED)).toBe(true);
    expect(log).toEqual(["root"]);
    resolve();
    await settle();
    expect(log).toEqual(["root", "lateEnd", "late", "sib"]);
    expect(sib.is(DISPOSED)).toBe(true);
  });

  /**
   * Question: README 880 says that when the last reader drops a weak
   * compute during an update, "the cleanups run once that update has
   * settled the readers' dependencies". The value, though, is dropped at
   * once (ComputeProto._drop), so a reader that picks the compute up again
   * in the same update (here the owner's re-run replaces the reader)
   * recomputes it from undefined.
   */
  test("a weak compute dropped and picked up again within one update recomputes from undefined", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      const w = c.compute((c, prev) => {
        log.push("w:" + prev);
        c.cleanup(() => log.push("wclean"));
        return 1;
      }, "seed", WEAK);
      c.effect((c) => {
        const v = c.val(s);
        c.effect((c) => log.push("child" + v + ":" + c.val(w)));
      });
    });
    s.set(1);
    expect(log).toEqual(["w:seed", "child0:1", "wclean", "w:undefined", "child1:1"]);
    r.dispose();
  });

  /**
   * Question: a weak compute's release cleanup that throws is thrown from
   * the write that dropped it; the owner's recover handlers are not asked
   * (a compute keeps no reference to its owner). A disposal's error goes
   * to the owners (README 692).
   */
  test("a throwing release cleanup of a weak compute is thrown from the write, not given to the root's handler", () => {
    const flip = signal(true);
    const log = [];
    const r = root((c) => {
      c.recover((e) => log.push("rec:" + e.error));
      const w = c.compute((c) => {
        c.cleanup(() => {
          throw "rel";
        });
        return 1;
      }, void 0, WEAK);
      c.effect((c) => {
        if (c.val(flip)) c.val(w);
      });
    });
    let thrown = null;
    try {
      flip.set(false);
    } catch (e) {
      thrown = e;
    }
    expect(log).toEqual([]);
    expect(thrown && thrown.error).toBe("rel");
    r.dispose();
    sanity();
  });

  test("an EAGER | DEFER compute does not run until read, and is eager from then on", () => {
    const s = signal(0);
    const log = [];
    let k;
    const r = root((c) => {
      k = c.compute((c) => {
        log.push("k" + c.val(s));
        return c.val(s);
      }, void 0, EAGER | DEFER);
    });
    s.set(1);
    expect(log).toEqual([]);
    expect(k.get()).toBe(1);
    s.set(2);
    expect(log).toEqual(["k1", "k2"]);
    r.dispose();
  });

  test("c.shield() in a recover handler does not lock the node", () => {
    const s = signal(0);
    const log = [];
    let A;
    const r = root((c) => {
      A = c.effect((c) => {
        c.recover(() => {
          c.shield();
          log.push("rec");
        });
        const v = c.val(s);
        log.push("A" + v);
        if (v === 1) throw "x";
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["A0", "A1", "rec", "A2"]);
    r.dispose();
    expect(A.is(DISPOSED)).toBe(true);
  });

  test("a resumed owner leaves a child whose own disposal waits frozen; the rest catch up", async () => {
    const s = signal(0);
    const d = deferred();
    const log = [];
    let A, B;
    const r = root((c) => {
      A = c.effect((c) => {
        B = c.effect((c) => {
          log.push("B" + c.val(s));
          c.cleanup(() => log.push("cleanB"));
          shielded(c, d.promise, null, "s");
        });
        c.effect((c) => log.push("C" + c.val(s)));
      });
    });
    A.pause();
    s.set(1);
    B.dispose();
    A.resume();
    expect(log).toEqual(["B0", "C0", "C1"]);
    d.resolve();
    await settle();
    expect(log).toEqual(["B0", "C0", "C1", "cleanB"]);
    s.set(2);
    expect(log).toEqual(["B0", "C0", "C1", "cleanB", "C2"]);
    r.dispose();
  });

  test("a child effect created by a spawn after an await is disposed by the spawn's re-run", async () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.spawn(async (c) => {
        const v = c.val(s);
        await c.suspend(tick());
        c.effect((c) => {
          log.push("child" + v);
          c.cleanup(() => log.push("clean" + v));
        });
      });
    });
    await settle();
    s.set(1);
    expect(log).toEqual(["child0", "clean0"]);
    await settle();
    expect(log).toEqual(["child0", "clean0", "child1"]);
    r.dispose();
    expect(log).toEqual(["child0", "clean0", "child1", "clean1"]);
  });
});

describe("randomized: re-entrant teardown", () => {
  /** A small seeded PRNG. */
  function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 4294967296;
    };
  }

  for (let seed = 1; seed <= 25; seed++) {
    test("seed " + seed + ": cleanups balance runs, nothing runs after its cleanup", () => {
      const rand = rng(seed * 7919);
      const sigs = [signal(0), signal(0), signal(0)];
      /** Cleanups write only sinks, which only the observers read: no cycles. */
      const sinks = [signal(0), signal(0)];
      const runs = new Map();
      const cleans = new Map();
      const dead = new Set();
      const violations = [];
      let id = 0;
      const roots = [];
      function build(c, depth) {
        const n = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < n; i++) {
          const me = ++id;
          const reads = sigs.filter(() => rand() < 0.5);
          const kind = Math.floor(rand() * 6);
          const target = sinks[Math.floor(rand() * sinks.length)];
          const pick = rand();
          c.effect((c) => {
            if (dead.has(me)) violations.push("ran-after-dispose:" + me);
            runs.set(me, (runs.get(me) || 0) + 1);
            for (const s of reads) c.val(s);
            c.cleanup(() => {
              cleans.set(me, (cleans.get(me) || 0) + 1);
              if (c.is(DISPOSED)) dead.add(me);
              const r = roots[Math.floor(pick * roots.length)];
              if (kind === 0) target.set((v) => v + 1);
              else if (kind === 1) batch(() => { target.set((v) => v + 2); sinks[0].set((v) => v + 1); });
              else if (kind === 2) r.pause();
              else if (kind === 3) r.resume();
              else if (kind === 4 && pick < 0.2) r.dispose();
            });
            if (depth < 3 && rand() < 0.6) build(c, depth + 1);
          });
        }
      }
      const observed = [];
      const obs = root((c) => {
        c.effect((c) => observed.push(c.val(sinks[0]) + c.val(sinks[1])));
      });
      for (let i = 0; i < 4; i++) {
        roots.push(root((c) => build(c, 0)));
      }
      for (let step = 0; step < 40; step++) {
        const pick = rand();
        try {
          if (pick < 0.7) {
            const s = sigs[Math.floor(rand() * 3)];
            if (rand() < 0.3) batch(() => { s.set((v) => v + 1); sigs[0].set((v) => v + 1); });
            else s.set((v) => v + 1);
          } else if (pick < 0.8) {
            roots[Math.floor(rand() * roots.length)].pause();
          } else if (pick < 0.95) {
            roots[Math.floor(rand() * roots.length)].resume();
          } else {
            roots[Math.floor(rand() * roots.length)].dispose();
          }
        } catch (e) {
          violations.push("threw:" + String(e && e.message ? e.message : e));
        }
      }
      for (const r of roots) {
        try {
          r.dispose();
        } catch (e) {
          violations.push("dispose-threw");
        }
      }
      for (const [me, n] of runs) {
        const cl = cleans.get(me) || 0;
        if (cl !== n) violations.push("unbalanced:" + me + ":" + n + "/" + cl);
      }
      if (observed[observed.length - 1] !== sinks[0].get() + sinks[1].get()) violations.push("observer-stale");
      obs.dispose();
      expect(violations).toEqual([]);
      sanity();
    });
  }
});

describe("randomized: sync owner chains over shielded leaves", () => {
  function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 4294967296;
    };
  }
  for (let seed = 1; seed <= 20; seed++) {
    test("seed " + seed + ": owners re-run once their shields end, never over them, and end current", async () => {
      const rand = rng(seed * 2654435761);
      const pick = (arr) => arr[Math.floor(rand() * arr.length)];
      const NS = 3;
      const sigs = [];
      for (let i = 0; i < NS; i++) sigs.push(signal(0));
      let violation = null;
      const fail = (m) => {
        if (violation === null) violation = m;
      };
      const cleanups = new Map();
      let nextId = 0;
      let pending = [];
      const inflight = new Set();
      const insts = [];
      const weakRuns = { n: 0, cleaned: 0 };

      function shape(depth) {
        const pos = { src: Math.floor(rand() * NS), leaf: depth >= 3 || rand() < 0.25, children: [], weak: rand() < 0.3 };
        if (!pos.leaf) {
          const n = 1 + Math.floor(rand() * 2);
          for (let i = 0; i < n; i++) pos.children.push(shape(depth + 1));
        }
        return pos;
      }
      const tops = [shape(0), shape(0)];
      const above = (a, b) => {
        for (let p = b; p; p = p.parent) if (p === a) return true;
        return false;
      };

      function create(c, pos, parent) {
        const inst = { pos, parent, node: null, seen: void 0, halt: false, disposed: false };
        insts.push(inst);
        if (pos.leaf) {
          inst.node = c.spawn(async (c) => {
            const v = c.val(sigs[pos.src]);
            inst.seen = v;
            const id = nextId++;
            cleanups.set(id, 0);
            c.cleanup(() => cleanups.set(id, cleanups.get(id) + 1));
            const act = { inst, ended: false, forced: false };
            if (rand() < 0.6) {
              c.shield();
              inflight.add(act);
            }
            const d = deferred();
            d.act = act;
            pending.push(d);
            try {
              await c.suspend(d.promise);
            } finally {
              act.ended = true;
              inflight.delete(act);
            }
          });
        } else {
          let weak = null;
          if (pos.weak) {
            weak = c.compute((c) => {
              weakRuns.n++;
              c.cleanup(() => weakRuns.cleaned++);
              return c.val(sigs[(pos.src + 1) % NS]);
            }, void 0, WEAK);
          }
          inst.node = c.effect((c) => {
            const v = c.val(sigs[pos.src]);
            if (inst.node !== null && inst.node.is(DISPOSED)) fail("disposed owner ran");
            for (const a of inflight) {
              if (!a.ended && !a.forced && above(inst, a.inst)) fail("owner re-ran over a shield");
            }
            for (let p = inst; p; p = p.parent) if (p.halt && inst.seen !== void 0) fail("paused owner ran");
            inst.seen = v;
            if (weak !== null && v % 2 === 0) c.val(weak);
            const id = nextId++;
            cleanups.set(id, 0);
            c.cleanup(() => cleanups.set(id, cleanups.get(id) + 1));
            for (const ch of pos.children) create(c, ch, inst);
          });
        }
        return inst;
      }
      const r = root((c) => {
        for (const t of tops) create(c, t, null);
      });
      const live = () => insts.filter((i) => !i.node.is(DISPOSED));
      for (let step = 0; step < 60; step++) {
        const op = rand();
        if (op < 0.4) {
          batch(() => {
            const n = 1 + Math.floor(rand() * 2);
            for (let k = 0; k < n; k++) sigs[Math.floor(rand() * NS)].set(Math.floor(rand() * 3));
          });
        } else if (op < 0.7) {
          if (pending.length) {
            const d = pick(pending);
            pending = pending.filter((x) => x !== d);
            d.resolve();
          }
        } else if (op < 0.78) {
          const ls = live().filter((i) => !i.pos.leaf);
          if (ls.length) {
            const i = pick(ls);
            i.node.refresh();
          }
        } else if (op < 0.84) {
          const ls = live().filter((i) => !i.pos.leaf && !insts.some((j) => j.halt && (above(i, j) || above(j, i))));
          if (ls.length) {
            const i = pick(ls);
            i.halt = true;
            i.node.pause();
          }
        } else if (op < 0.92) {
          const ls = insts.filter((i) => i.halt);
          if (ls.length) {
            const i = pick(ls);
            i.halt = false;
            i.node.resume();
          }
        } else if (op < 0.96) {
          const ls = live();
          if (ls.length) {
            const i = pick(ls);
            for (const a of inflight) if (above(i, a.inst)) a.forced = true;
            i.node.dispose(true);
            if (!i.node.is(DISPOSED)) fail("dispose(true) left it alive");
          }
        }
        await settle();
        if (violation !== null) throw new Error(violation + " @ step " + step);
      }
      for (const i of insts) {
        if (i.halt) {
          i.halt = false;
          if (!i.node.is(DISPOSED)) i.node.resume();
        }
      }
      for (let k = 0; k < 60 && pending.length; k++) {
        const ps = pending;
        pending = [];
        for (const d of ps) d.resolve();
        await settle();
        await settle();
      }
      if (violation !== null) throw new Error(violation + " @ quiesce");
      for (const i of live()) {
        if (i.seen !== sigs[i.pos.src].get()) throw new Error("not current");
      }
      r.dispose();
      for (const [id, n] of cleanups) {
        if (n !== 1) throw new Error("cleanup " + id + " ran " + n);
      }
      expect(weakRuns.cleaned).toBe(weakRuns.n);
      sanity();
    });
  }
});

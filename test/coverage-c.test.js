import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/**
 * Branches that only a disposal racing a run reaches: a frozen tree, a
 * held task disposed before its replay, a held step that fails, and a
 * disposal that waited for a step whose lock came off before its run
 * settled.
 */

const tick = () => Promise.resolve();
const settle = async (n = 20) => {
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

describe("a disposal asked for while a settle runs", () => {
  test("a task disposed by a dep its settle pulls is disposed after the settle: it finalizes once", async () => {
    const s = signal(1);
    const d = deferred();
    const log = [];
    let t;
    const r = root((r) => {
      const k = r.compute((cx) => {
        if (cx.get(s) === 2) {
          c.dispose(t);
        }
        return 0;
      });
      t = r.task((cx) => {
        cx.get(k);
        cx.finalize(() => log.push("final"));
        return d.promise;
      });
    });
    c.set(s, 2);
    d.resolve("a");
    await settle();
    expect(t.is(Status.Disposed)).toBe(true);
    expect(log).toEqual(["final"]);
    c.dispose(r);
  });
});

describe("a soft-shielded spawn in a frozen tree", () => {
  test("refreshed after its owner's disposal froze it, its run settles and it never runs again", async () => {
    const log = [];
    const dh = deferred();
    const ds = deferred();
    let sp;
    const r = root((r) => {
      r.cleanup(() => log.push("root clean"));
      r.spawn(async (cx) => {
        cx.shield(true);
        await cx.suspend(dh.promise);
        log.push("hard done");
      });
      sp = r.spawn((cx) => {
        log.push("soft run");
        cx.shield();
        cx.cleanup(() => log.push("soft clean"));
        return ds.promise.then(() => log.push("soft done"));
      });
    });
    /** The disposal waits for the hard shield: the tree is frozen. */
    c.dispose(r);
    c.refresh(sp);
    ds.resolve();
    await settle();
    expect(log).toEqual(["soft run", "soft done"]);
    dh.resolve();
    await settle();
    expect(log).toEqual(["soft run", "soft done", "hard done", "soft clean", "root clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
  });
});

describe("what waited for a held step, replayed late", () => {
  test("a held task gone stale, disposed before its replay, does not run again", async () => {
    const log = [];
    const s = signal(1);
    const d = deferred();
    let t;
    const r = root((r) => {
      t = r.task(async (cx) => {
        const v = cx.get(s);
        log.push("run " + v);
        cx.cleanup(() => log.push("clean " + v));
        await cx.suspend(d.promise);
        log.push("continued " + v);
        /** Queued before the replay that the next suspend schedules. */
        Promise.resolve().then(() => {
          log.push("dispose");
          c.dispose(t);
        });
        await cx.suspend(tick());
        log.push("never");
      });
      r.effect((cx) => {
        cx.get(t);
      });
    });
    d.resolve();
    queueMicrotask(() => c.set(s, 2));
    await settle();
    expect(log).toEqual(["run 1", "continued 1", "dispose", "clean 1"]);
    expect(t.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });

  test("a held step that fails after its disposal in the window goes to its own handler, and the disposal follows", async () => {
    const log = [];
    const d = deferred();
    let sp;
    const r = root((r) => {
      r.recover(() => log.push("root recover"));
      sp = r.spawn(async (cx) => {
        cx.shield();
        cx.recover((e) => log.push("own recover " + e.error.message));
        cx.cleanup(() => log.push("clean"));
        await cx.suspend(d.promise);
        log.push("continued");
        throw new Error("boom");
      });
    });
    d.resolve();
    queueMicrotask(() => c.dispose(sp));
    await settle();
    expect(log).toEqual(["continued", "own recover boom", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });

  test("a soft-shielded run that settles after its step's lock came off, but before the disposal that waited for it, is disposed and not run again", async () => {
    const log = [];
    const d = deferred();
    let sp;
    const r = root((r) => {
      sp = r.spawn(async (cx) => {
        log.push("run");
        cx.shield();
        cx.cleanup(() => log.push("clean"));
        await cx.suspend(d.promise);
        /** A raw await: the step's lock comes off before the run ends. */
        await null;
        log.push("end");
      });
    });
    d.resolve();
    queueMicrotask(() => {
      /** The disposal waits for the step; the refresh is held back. */
      c.dispose(sp);
      c.refresh(sp);
    });
    await settle();
    expect(log).toEqual(["run", "end", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });
});

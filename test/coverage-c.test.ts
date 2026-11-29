import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Spawn } from "#anod";

/**
 * Branches that only a disposal racing a run reaches: a frozen tree, a
 * shielded step that fails, and a disposal that waited for a run that
 * settled.
 */

const tick = () => Promise.resolve();
const settle = async (n = 20) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};

function deferred() {
  let resolve!: (value?: any) => void, reject!: (error?: any) => void;
  const promise = new Promise<any>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("a disposal asked for while a settle runs", () => {
  test("a task disposed by a dep its settle pulls is disposed after the settle: it finalizes once", async () => {
    const s = c.signal(1);
    const d = deferred();
    const log: any[] = [];
    let t: any;
    const r = c.root((r) => {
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
    const log: any[] = [];
    const dh = deferred();
    const ds = deferred();
    let sp!: Spawn;
    const r = c.root((r) => {
      r.cleanup(() => log.push("root clean"));
      r.spawn((cx) => {
        cx.shield(true);
        cx.suspend(dh.promise, () => {
          log.push("hard done");
        });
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

describe("what waited for a shielded run", () => {
  test("a shielded step that fails after its disposal was asked goes to its own handler, and the disposal follows", async () => {
    const log: any[] = [];
    const d = deferred();
    let sp!: Spawn;
    const r = c.root((r) => {
      r.recover(() => log.push("root recover"));
      sp = r.spawn((cx) => {
        cx.shield(true);
        cx.recover((e) => log.push("own recover " + (e.error as any).message));
        cx.cleanup(() => log.push("clean"));
        cx.suspend(d.promise, () => {
          log.push("continued");
          throw new Error("boom");
        });
      });
    });
    /** The disposal waits for the run in flight. */
    c.dispose(sp);
    d.resolve();
    await settle();
    expect(log).toEqual(["continued", "own recover boom", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });

  test("a shielded run that settles before the disposal that waited for it is disposed, and a refresh held back is not run", async () => {
    const log: any[] = [];
    const d = deferred();
    let sp!: Spawn;
    const r = c.root((r) => {
      sp = r.spawn((cx) => {
        log.push("run");
        cx.shield(true);
        cx.cleanup(() => log.push("clean"));
        cx.suspend(d.promise, () => {
          log.push("end");
        });
      });
    });
    /** The disposal waits for the run; the refresh is held back. */
    c.dispose(sp);
    c.refresh(sp);
    d.resolve();
    await settle();
    expect(log).toEqual(["run", "end", "clean"]);
    expect(sp.is(Status.Disposed)).toBe(true);
    c.dispose(r);
  });
});
